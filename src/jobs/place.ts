const TRACE = "https://cloudflare.com/cdn-cgi/trace";

/**
 * Asks Cloudflare in which data centre this run is: a Worker can't read that itself. It is only for
 * the log, so no job waits for the answer and none fails without it.
 */
export const placeOf = (): { readonly seen: string | undefined } => {
  const place: { seen: string | undefined } = { seen: undefined };
  void fetch(TRACE)
    .then((response) => response.text())
    .then(
      (trace) => {
        place.seen = /^colo=(\w+)$/m.exec(trace)?.[1];
      },
      () => {},
    );
  return place;
};
