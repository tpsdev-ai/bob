- **`bob login` and `bob logout` read the operator's provider registry (#356).** They refused an agent whose
  `bob.yaml` sets a `base_url` for a provider that only that file has.
