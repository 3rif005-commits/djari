import "@testing-library/jest-dom/vitest";

// jsdom lacks these browser APIs. Server tests run in node, where Element doesn't exist.
if (typeof Element !== "undefined") Element.prototype.scrollIntoView ??= function () {};
