resource "google_secret_manager_secret_iam_member" "webhook_reads_channel_secret" {
  secret_id = google_secret_manager_secret.line_channel.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${data.google_service_account.webhook.email}"
}

resource "google_cloud_tasks_queue_iam_member" "webhook_enqueues" {
  name     = google_cloud_tasks_queue.receipts.name
  location = google_cloud_tasks_queue.receipts.location
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:${data.google_service_account.webhook.email}"
}

resource "google_cloud_tasks_queue_iam_member" "worker_enqueues" {
  name     = google_cloud_tasks_queue.receipts.name
  location = google_cloud_tasks_queue.receipts.location
  role     = "roles/cloudtasks.enqueuer"
  member   = "serviceAccount:${google_service_account.worker.email}"
}

resource "google_service_account_iam_member" "webhook_uses_dispatch_identity" {
  service_account_id = google_service_account.dispatch.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${data.google_service_account.webhook.email}"
}

resource "google_service_account_iam_member" "worker_uses_dispatch_identity" {
  service_account_id = google_service_account.dispatch.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.worker.email}"
}

resource "google_project_iam_member" "webhook_uses_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${data.google_service_account.webhook.email}"
}

resource "google_project_iam_member" "worker_uses_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.worker.email}"
}

# The Cloud Tasks service agent already holds roles/cloudtasks.serviceAgent at project level.
resource "google_service_account_iam_member" "tasks_agent_uses_dispatch_identity" {
  service_account_id = google_service_account.dispatch.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:service-${data.google_project.prod.number}@gcp-sa-cloudtasks.iam.gserviceaccount.com"
}

resource "google_service_account_iam_member" "deployer_attaches_worker" {
  service_account_id = google_service_account.worker.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:github-deployer@${var.project_id}.iam.gserviceaccount.com"
}

resource "google_cloud_run_v2_service_iam_member" "dispatch_invokes_worker" {
  count    = var.receipt_worker_service_name == null ? 0 : 1
  name     = var.receipt_worker_service_name
  location = var.region
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.dispatch.email}"
}
