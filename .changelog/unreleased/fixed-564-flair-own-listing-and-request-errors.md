- **`flair_list` own listings keep only the caller's rows, and a failed Flair request reports the method, path and status without the response body.**

  Without `source`, or with the caller's own id, a listing drops rows whose `agentId` is another agent; private rows stay. A failed Flair request's error names the method, the path and the status.
