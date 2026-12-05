terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12.0"
    }
  }
}

# google-github-actions/auth exports GOOGLE_CLOUD_PROJECT in both WIF workflows.
provider "google" {}
