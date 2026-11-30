/** An error whose message can be shown to the user as is. It never quotes a cell. */
export class ReadError extends Error {}

/** "1,234,567" */
export const count = (n: number) => n.toLocaleString("en-US");
