import { useLayoutEffect, useRef, type MutableRefObject } from "react";

/** A ref that always holds the latest value, for effects that react to one trigger but read other current values. */
export function useLatest<T>(value: T): MutableRefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
