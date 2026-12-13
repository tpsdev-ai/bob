- **`flair_list` own listings refuse a page carrying a row with a missing or nonmatching `agentId`, and the HTTP status error names only method, path and status.**

  `FlairHttpClient.listOwnPage` is the tool's own-listing entry point. After response-shape and length validation, a served row whose `agentId` is missing or not the caller's refuses the page with the count named. The HTTP status error raised by `FlairHttpClient.signedFetch` contains only the method, request path and status code.
