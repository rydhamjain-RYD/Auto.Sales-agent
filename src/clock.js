// Central clock so tests can move time forward.
let offsetMs = 0;
export const now = () => Date.now() + offsetMs;
export const advance = (ms) => { offsetMs += ms; };
export const resetClock = () => { offsetMs = 0; };
