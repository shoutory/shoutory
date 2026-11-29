// Sends every request to one simulator whatever host it asked for, and keeps the path and query.
export function onto(simulatorUrl: string): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return fetch(new URL(`${url.pathname}${url.search}`, simulatorUrl), init);
  };
}
