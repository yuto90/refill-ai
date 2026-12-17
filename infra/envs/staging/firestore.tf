resource "google_firestore_database" "default" {
  name        = "(default)"
  location_id = "asia-northeast1"
  type        = "FIRESTORE_NATIVE"

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_firestore_field" "applications_ttl" {
  database   = google_firestore_database.default.name
  collection = "applications"
  field      = "expiresAt"

  ttl_config {}
}

resource "google_firestore_field" "flex_waitlists_ttl" {
  database   = google_firestore_database.default.name
  collection = "flexWaitlists"
  field      = "expiresAt"

  ttl_config {}
}
