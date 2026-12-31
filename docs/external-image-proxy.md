# Pictures in a mail

The app asks `POST /api/image-proxy` for each picture that a person allowed, with the
address of the picture as the body. The code is reader's, `@remit/backend/image-proxy`,
and the self-hosted server runs the same. It holds the rules for an address and for each
redirect, the retries, the limits and the headers of the answer, and reader tests them.

The Worker adds this:

- **The person.** The route is behind Access and the rate limit of the person, and it
  touches no D1, R2 or Durable Object.
- **The body only.** Workers invocation logs record the URL of a request and not its body.
  So the address of a picture is never in the path, the query or a header. A GET answers
  405.
- **The fetch.** It passes the `fetch` of the Worker. The Worker is on a custom domain
  without an origin server, so that `fetch` reaches only the public Internet, also when a
  public name points to an address inside a network. The code counts on this. A
  self-hosted server passes a `fetch` that checks the address as it connects.

Each picture that isn't delivered leaves one `event = image.refused` line with a `reason`,
and nothing of the address:

| `reason`           | Meaning                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| `Scheme`           | An address or a redirect is not HTTP(S)                                                               |
| `Port`             | An address or a redirect names a port other than 80 and 443                                           |
| `Credentials`      | An address or a redirect carries a user name or password                                              |
| `Hostname`         | The address cannot be read, or an address or a redirect names a refused host                          |
| `Address`          | The `fetch` of a self-hosted server refused the address. A Worker never logs it                       |
| `TooManyRedirects` | More than 20 redirects                                                                                |
| `Upstream`         | Another status, a redirect without a usable `Location`, ten failed attempts, or a body that broke off |
| `MediaType`        | The answer is not an image, or is SVG                                                                 |
| `TooLarge`         | More than 10 MiB, declared or while streaming                                                         |

A body that breaks off or grows too large is refused after its 200 has been sent, so its
`http.response` line still says 200. A client that stops reading leaves no refusal.

[Workers invocation logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-logs)
and [Workers network isolation](https://blog.cloudflare.com/workers-environment-live-object-bindings/).
