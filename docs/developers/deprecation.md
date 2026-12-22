# Removing a route

Breaking changes to the REST API arrive under a new prefix (`/api/v2`), not inside `/api/v1`.

A route that is on its way out keeps working for at least twelve months from the day it is first marked. Until its
last day, every answer of the route carries:

- `Deprecation: @<unix time>`: since when (RFC 9745)
- `Sunset: <date>`: the day it stops working (RFC 8594)
- `Link: <guide>; rel="deprecation"`: how to move

The route is also marked `deprecated` in the OpenAPI document, and the request log of your workspace marks the
calls made to it. From the sunset on it answers `410` with the code `route_sunset` and names the replacement.

No route is deprecated today.
