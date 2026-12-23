- **`provider.fallbacks` is read and checked at start.** bob.yaml may list up
  to four further providers, in the order bob will try them; bob checks each
  entry's key, model, address and window, and `bob models <agent>` writes the
  entries that name a `base_url`. bob does not switch to them yet.
