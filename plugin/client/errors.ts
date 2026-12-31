/** Why a call failed, without what Paseo puts around it. */
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^Request failed: /, "").replace(/(?:\s+(?:requestType|code)=\S+)+\s*$/, "");

/** For a change that was refused: the reason, which says itself that nothing was done, or else "Not saved: " before it. */
export const notSaved = (e: unknown) => errorText(e).replace(/^(?!Not )/, "Not saved: ");
