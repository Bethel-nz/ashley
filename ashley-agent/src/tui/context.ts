import { createContext, useContext } from "solid-js";
import type { TuiStore } from "./state";

export interface TuiContextValue extends TuiStore {
	submitMessage(text: string): Promise<void>;
	startSession?(): Promise<void>;
}

export const TuiContext = createContext<TuiContextValue>();

export function useTui() {
	const store = useContext(TuiContext);
	if (!store) throw new Error("useTui must be used within TuiProvider");
	return store;
}
