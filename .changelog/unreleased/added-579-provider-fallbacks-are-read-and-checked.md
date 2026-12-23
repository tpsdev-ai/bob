- **`provider.fallbacks` is read, and checked when a running agent starts.**
  bob.yaml may list up to four further providers, in the order bob will try
  them. bob checks each entry's window, its credential when it needs one, the
  model of every entry except an `env` row's, and a keyless entry's address. `bob models <agent>`
  writes the entries that name a `base_url`. bob does not switch to them yet.
