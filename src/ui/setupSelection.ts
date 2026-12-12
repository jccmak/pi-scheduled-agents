import type { ChatStarter } from "./chatStarters";

export interface SetupStarterState {
	composerValue: string;
	draftBeforePendingSetup: string | null;
	pendingStarter: ChatStarter | null;
	authoringMode: boolean;
}

/** Completion keeps the chosen prompt and intent; dismissal restores the unsent composer draft. */
export function settleSetupStarter(state: SetupStarterState, completed: boolean): SetupStarterState {
	if (completed) return { ...state, draftBeforePendingSetup: null, pendingStarter: null };
	if (state.draftBeforePendingSetup === null) return state;
	return {
		...state,
		composerValue: state.draftBeforePendingSetup,
		draftBeforePendingSetup: null,
		pendingStarter: null,
		authoringMode: false,
	};
}
