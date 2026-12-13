# Detach the legacy LINE channel secret from Terraform state without destroying the Secret Manager resource.
removed {
  from = google_secret_manager_secret.line_channel

  lifecycle {
    destroy = false
  }
}
