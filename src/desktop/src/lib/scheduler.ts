export type Schedule = (callback: () => void) => () => void;

export const frameSchedule: Schedule = (callback) => {
  if (typeof requestAnimationFrame === "function") {
    const handle = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(handle);
  }
  const handle = setTimeout(callback, 16);
  return () => clearTimeout(handle);
};

export const immediateSchedule: Schedule = (callback) => {
  callback();
  return () => undefined;
};
