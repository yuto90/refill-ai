terraform {
  backend "gcs" {
    prefix = "refill-ai/staging"
  }
}
