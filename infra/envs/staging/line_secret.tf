# Only metadata enters state. A channel administrator supplies the version in Secret Manager.
resource "google_secret_manager_secret" "line_channel" {
  secret_id = "line-channel-secret"
  replication {
    user_managed {
      replicas {
        location = "asia-northeast1"
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_secret_manager_secret.line_channel
  id = "line-channel-secret"
}
