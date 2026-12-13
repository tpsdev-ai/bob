- **`flair_list` own listings keep only the caller's rows, and the HTTP status error raised by `FlairHttpClient.signedFetch` contains only the method, request path and status code.**

  Without `source`, or with the caller's own id, a listing drops rows whose `agentId` is another agent; private rows stay. The HTTP status error raised by `FlairHttpClient.signedFetch` contains only the method, request path and status code.
