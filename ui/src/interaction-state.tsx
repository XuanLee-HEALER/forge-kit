import {
  createContext,
  type ComponentPropsWithoutRef,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

interface SavedInteractions {
  values: Map<string, unknown>;
  positions: Map<string, unknown>;
  rechecking: () => boolean;
}
const InteractionContext = createContext<SavedInteractions | null>(null);

/** Retain selectors during binding verification without keeping data components mounted. */
export function InteractionProvider({
  rechecking,
  resetVersion,
  navigation,
  children,
}: {
  rechecking: () => boolean;
  resetVersion: number;
  navigation: object;
  children: ReactNode;
}) {
  const values = useMemo(() => new Map<string, unknown>(), [resetVersion]);
  const positions = useMemo(() => new Map<string, unknown>(), [resetVersion, navigation]);
  useLayoutEffect(() => {
    // User intent takes precedence even while the verified subtree is detached.
    const cancel = () => positions.clear();
    const events = ["pointerdown", "keydown", "wheel", "touchstart", "click", "input", "change"];
    for (const event of events) document.addEventListener(event, cancel, true);
    return () => {
      for (const event of events) document.removeEventListener(event, cancel, true);
      positions.clear();
    };
  }, [positions]);
  return (
    <InteractionContext.Provider value={{ values, positions, rechecking }}>
      {children}
    </InteractionContext.Provider>
  );
}

export function useInteractionState<T>(
  key: string,
  initial: T | (() => T),
  save?: (value: T) => T,
): [T, Dispatch<SetStateAction<T>>];
export function useInteractionState<T>(key: string): [T | undefined, Dispatch<SetStateAction<T | undefined>>];
/** Restore only local interaction choices when a previously detached component remounts. */
export function useInteractionState<T>(key: string, initial?: T | (() => T), save?: (value: T) => T) {
  const owner = useContext(InteractionContext);
  const saved = owner?.values;
  const [value, setValue] = useState<T | undefined>(() =>
    saved?.has(key)
      ? (saved.get(key) as T)
      : typeof initial === "function"
        ? (initial as () => T)()
        : initial,
  );
  const latest = useRef(value);
  const saveValue = useRef(save);
  useLayoutEffect(() => {
    latest.current = value;
    saveValue.current = save;
  }, [value, save]);
  useLayoutEffect(() => {
    saved?.delete(key);
    return () => {
      if (owner?.rechecking())
        saved?.set(key, saveValue.current ? saveValue.current(latest.current as T) : latest.current);
      else saved?.delete(key);
    };
  }, [saved, key]);
  return [value, setValue];
}

interface ViewportPosition {
  pageTop: number;
  pageLeft: number;
}

const viewportKey = "page.viewport";

/** Restore the document position once asynchronously mounted content can accommodate it. */
export function InteractionViewport({ children }: { children: ReactNode }) {
  const owner = useContext(InteractionContext);
  const saved = owner?.positions;
  useLayoutEffect(() => {
    const restore = () => {
      const position = saved?.get(viewportKey) as ViewportPosition | undefined;
      if (!position) return;
      if (document.activeElement !== document.body && !document.activeElement?.closest("main")) {
        saved?.delete(viewportKey);
        return;
      }
      const page = document.scrollingElement;
      if (!page) return;
      // A shorter intermediate layout would silently clamp the saved coordinates.
      if (
        page.scrollHeight - page.clientHeight < position.pageTop ||
        page.scrollWidth - page.clientWidth < position.pageLeft
      )
        return;
      window.scrollTo({ left: position.pageLeft, top: position.pageTop, behavior: "instant" });
      saved?.delete(viewportKey);
    };
    const observer = new ResizeObserver(restore);
    observer.observe(document.body);
    window.addEventListener("resize", restore);
    restore();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", restore);
      if (owner?.rechecking()) {
        if (!saved?.has(viewportKey))
          saved?.set(viewportKey, { pageTop: window.scrollY, pageLeft: window.scrollX });
      } else saved?.delete(viewportKey);
    };
  }, [saved]);
  return <>{children}</>;
}

interface ElementPosition {
  top: number;
  left: number;
  focused: boolean;
}

/** Discard detached element coordinates whose identities are absent from the newly verified view. */
export function useRetainInteractionPositions(keys: readonly string[]) {
  const saved = useContext(InteractionContext)?.positions;
  useLayoutEffect(() => {
    const retained = new Set(keys.map((key) => JSON.stringify(["position", key])));
    for (const key of saved?.keys() ?? []) {
      if (key !== viewportKey && !retained.has(key)) saved?.delete(key);
    }
  }, [saved, keys]);
}

/** Retain the position of a verified evidence element until that same identity remounts. */
export function useInteractionPosition<T extends HTMLElement>(
  key: string,
  mode: "scroll" | "summary" | "focus" = "scroll",
) {
  const ref = useRef<T>(null);
  const owner = useContext(InteractionContext);
  const saved = owner?.positions;
  const positionKey = JSON.stringify(["position", key]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const focusTarget = mode === "summary" ? element.querySelector<HTMLElement>(":scope > summary") : element;
    const restore = () => {
      const position = saved?.get(positionKey) as ElementPosition | undefined;
      if (!position) {
        observer.disconnect();
        mutations.disconnect();
        return;
      }
      if (!element.getClientRects().length) return;
      if (
        element.scrollHeight - element.clientHeight < position.top ||
        element.scrollWidth - element.clientWidth < position.left
      )
        return;
      element.scrollTop = position.top;
      element.scrollLeft = position.left;
      if (position.focused && document.activeElement === document.body)
        focusTarget?.focus({ preventScroll: true });
      saved?.delete(positionKey);
      observer.disconnect();
      mutations.disconnect();
    };
    // Wait for the remounted resource to accommodate its saved coordinates.
    const observer = new ResizeObserver(restore);
    const observeContents = () => {
      observer.disconnect();
      observer.observe(element);
      for (const child of element.children) observer.observe(child);
      restore();
    };
    const mutations = new MutationObserver(observeContents);
    if (saved?.has(positionKey)) {
      mutations.observe(element, { childList: true, subtree: true, characterData: true });
      observeContents();
    }
    return () => {
      observer.disconnect();
      mutations.disconnect();
      if (!owner?.rechecking()) {
        saved?.delete(positionKey);
        return;
      }
      if (saved?.has(positionKey)) return;
      const focused = focusTarget === document.activeElement;
      if (!focused && (mode === "focus" || (!element.scrollTop && !element.scrollLeft))) return;
      saved?.set(positionKey, {
        top: element.scrollTop,
        left: element.scrollLeft,
        focused,
      });
    };
  }, [saved, positionKey, mode]);
  return ref;
}

/** Retain a mounted scroll region under its evidence identity. */
export function InteractionRegion({
  stateKey,
  ...props
}: ComponentPropsWithoutRef<"div"> & { stateKey: string }) {
  const position = useInteractionPosition<HTMLDivElement>(stateKey);
  return <div {...props} ref={position} />;
}

/** Preserve independently scrollable preformatted evidence. */
export function InteractionPre({
  stateKey,
  ...props
}: ComponentPropsWithoutRef<"pre"> & { stateKey: string }) {
  const position = useInteractionPosition<HTMLPreElement>(stateKey);
  return <pre {...props} ref={position} />;
}

/** Retain summary focus for a disclosure whose open state belongs to its caller. */
export function InteractionControlledDetails({
  stateKey,
  ...props
}: ComponentPropsWithoutRef<"details"> & { stateKey: string }) {
  const position = useInteractionPosition<HTMLDetailsElement>(stateKey, "summary");
  return <details {...props} ref={position} />;
}

/** Preserve native disclosure choices along with the surrounding panel's controls. */
export function InteractionDetails({
  stateKey,
  open: initial = false,
  onToggle,
  ...props
}: ComponentPropsWithoutRef<"details"> & { stateKey: string }) {
  const position = useInteractionPosition<HTMLDetailsElement>(stateKey, "summary");
  const [open, setOpen] = useInteractionState(stateKey, initial, (value) => position.current?.open ?? value);
  return (
    <details
      {...props}
      ref={position}
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        onToggle?.(event);
      }}
    />
  );
}
