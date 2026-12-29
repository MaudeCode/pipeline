// @ts-check
// Talking to the server: API calls, what a page kept from its last visit, and the page lifecycle (first view, live reloads, following GitHub).
/** @typedef {import("./http.js").FullRead} FullRead */
/** @typedef {import("./live.js").Change} Change */
export { api, readGroup } from "./http.js";
export { keep, keepAnswer, newer, paintKept, recall, recallAnswer } from "./cache.js";
export { following, refresh, saveRevision, start } from "./live.js";
