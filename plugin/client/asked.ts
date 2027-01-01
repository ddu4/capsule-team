// What the screen asks on a timer. Nothing is asked while the app is in the background or its window is hidden, and at once when it is shown again.
import { useQuery, type Query, type UseQueryOptions } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { AppState } from "react-native";

const subscribe = (changed: () => void) => {
  const subscription = AppState.addEventListener("change", changed);
  return () => subscription.remove();
};

export const useShown = () => useSyncExternalStore(subscribe, () => AppState.currentState !== "background");

/** An answered card takes no second answer. If it is still there after this, the answer did not arrive and can be given again. */
export function useSent({ isPending, isSuccess, reset }: { isPending: boolean; isSuccess: boolean; reset(): void }) {
  useEffect(() => {
    if (!isSuccess) return;
    const timer = setTimeout(reset, 5_000);
    return () => clearTimeout(timer);
  }, [isSuccess, reset]);
  return isPending || isSuccess;
}

export function useAsked<T>({ every, ...options }: UseQueryOptions<T> & { every: number | ((data: T | undefined) => number) }) {
  const shown = useShown();
  const query = useQuery<T>({
    ...options,
    refetchInterval: shown && ((q: Query<T>) => (typeof every === "number" ? every : every(q.state.data))),
    // A page that is opened again shows what holds now, not what it held when it was left.
    refetchOnMount: "always", refetchOnWindowFocus: "always",
  });
  const { refetch } = query;
  const was = useRef(shown);
  useEffect(() => {
    if (shown && !was.current) void refetch({ cancelRefetch: false });
    was.current = shown;
  }, [shown, refetch]);
  return query;
}
