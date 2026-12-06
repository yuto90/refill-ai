resource "google_firestore_database" "default" {
  name        = "(default)"
  location_id = "asia-northeast1"
  type        = "FIRESTORE_NATIVE"

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_firestore_field" "webhook_events_ttl" {
  database   = google_firestore_database.default.name
  collection = "webhookEvents"
  field      = "expiresAt"

  ttl_config {}
}
