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

/** Preserve native disclosure choices along with the surrounding panel's controls. */
export function InteractionDetails({
  stateKey,
  open: initial = false,
  onToggle,
  ...props
}: ComponentPropsWithoutRef<"details"> & { stateKey: string }) {
  const [open, setOpen] = useInteractionState(stateKey, initial);
  return (
    <details
      {...props}
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        onToggle?.(event);
      }}
    />
  );
}
