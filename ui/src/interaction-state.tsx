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
  rechecking: () => boolean;
}
const InteractionContext = createContext<SavedInteractions | null>(null);

/** Retain selectors during binding verification without keeping data components mounted. */
export function InteractionProvider({
  rechecking,
  resetVersion,
  children,
}: {
  rechecking: () => boolean;
  resetVersion: number;
  children: ReactNode;
}) {
  const values = useMemo(() => new Map<string, unknown>(), [resetVersion]);
  return <InteractionContext.Provider value={{ values, rechecking }}>{children}</InteractionContext.Provider>;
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

/** Capture document scroll before the workbench removes its unverified subtree. */
export function InteractionViewport({ children }: { children: ReactNode }) {
  const owner = useContext(InteractionContext);
  const saved = owner?.values;
  useLayoutEffect(() => {
    const position = saved?.get(viewportKey) as ViewportPosition | undefined;
    saved?.delete(viewportKey);
    if (position && document.activeElement === document.body)
      window.scrollTo(position.pageLeft, position.pageTop);
    return () => {
      if (owner?.rechecking()) saved?.set(viewportKey, { pageTop: window.scrollY, pageLeft: window.scrollX });
      else saved?.delete(viewportKey);
    };
  }, [saved]);
  return <>{children}</>;
}

interface ElementPosition {
  top: number;
  left: number;
  pageTop: number;
  pageLeft: number;
  focused: boolean;
  restoreViewport: boolean;
}

/** Retain the position of a verified evidence element until that same identity remounts. */
export function useInteractionPosition<T extends HTMLElement>(
  key: string,
  mode: "scroll" | "summary" | "focus" = "scroll",
) {
  const ref = useRef<T>(null);
  const owner = useContext(InteractionContext);
  const saved = owner?.values;
  const positionKey = JSON.stringify(["position", key]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const focusTarget = mode === "summary" ? element.querySelector<HTMLElement>(":scope > summary") : element;
    const position = saved?.get(positionKey) as ElementPosition | undefined;
    saved?.delete(positionKey);
    if (position) {
      element.scrollTop = position.top;
      element.scrollLeft = position.left;
      if (document.activeElement === document.body) {
        if (position.restoreViewport) window.scrollTo(position.pageLeft, position.pageTop);
        if (position.focused) focusTarget?.focus({ preventScroll: true });
      }
    }
    return () => {
      if (!owner?.rechecking()) {
        saved?.delete(positionKey);
        return;
      }
      const focused = focusTarget === document.activeElement;
      const viewport = saved?.get(viewportKey) as ViewportPosition | undefined;
      if (mode === "focus" && !focused) return;
      saved?.set(positionKey, {
        top: element.scrollTop,
        left: element.scrollLeft,
        pageTop: viewport?.pageTop ?? window.scrollY,
        pageLeft: viewport?.pageLeft ?? window.scrollX,
        focused,
        restoreViewport: mode === "scroll" || focused,
      });
    };
  }, [saved, positionKey, mode]);
  return ref;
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
