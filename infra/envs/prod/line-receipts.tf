data "google_project" "prod" {
  project_id = var.project_id
}

# Reuse the existing bootstrap identity for the public webhook.
data "google_service_account" "webhook" {
  account_id = "refill-runtime"
}

resource "google_service_account" "worker" {
  account_id   = "refill-line-worker"
  display_name = "LINE receipt worker runtime"
}

resource "google_service_account" "dispatch" {
  account_id   = "refill-line-dispatch"
  display_name = "Cloud Tasks OIDC identity for LINE receipts"
}

# Shared Cloud Tasks queue for LINE webhook receipts and internal refill/timeout/slot-close tasks.
resource "google_cloud_tasks_queue" "receipts" {
  name     = "refill-prod-line-receipts"
  location = var.region

  rate_limits {
    max_dispatches_per_second = 1
    max_concurrent_dispatches = 1
  }

  retry_config {
    max_attempts       = 3
    min_backoff        = "10s"
    max_backoff        = "30s"
    max_doublings      = 1
    max_retry_duration = "0s"
  }
}

# Channel administrators add the secret version outside of Terraform.
resource "google_secret_manager_secret" "line_channel" {
  secret_id = "line-channel-secret"
  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}
