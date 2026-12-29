// A module that takes a while to arrive, as a page's words do on a slow machine. A module is evaluated once, so only the
// first import of a test file is held.
await new Promise((done) => setTimeout(done, 300));

export const heading = "Arrived";
