- **The publish test expects each platform's checkout-removal error code.** The
  test for an unremovable checkout expects `ENOTEMPTY` on darwin and `EACCES`
  elsewhere. No product code changes.
