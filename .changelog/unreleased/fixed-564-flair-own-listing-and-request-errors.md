- **`flair_list` own listings refuse a page carrying another agent's row, and the HTTP status error names only method, path and status.**

  `FlairHttpClient.listOwnPage` is the tool's own-listing entry point, with `listOwn` as its rows-only wrapper; a served row whose `agentId` is not the caller's refuses the page with the count named. The HTTP status error raised by `FlairHttpClient.signedFetch` contains only the method, request path and status code.
