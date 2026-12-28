variable "project" {
  type        = string
  description = "Name every resource derives from: the Worker, D1 database, the Secrets Store it looks up, Access application and policies, and the prefix of the bucket, queues and tokens. project in deploy.config.json."
}

variable "stage" {
  type        = string
  description = "Deployment stage. prod keeps the project name and owns the account-wide debug token and usage alerts; dev suffixes every name with -dev. Both look up the Secrets Store tofu-bootstrap --secrets-store creates."
  validation {
    condition     = contains(["prod", "dev"], var.stage)
    error_message = "stage is prod or dev."
  }
}

variable "account_id" {
  type        = string
  description = "Cloudflare account that owns the Worker and its storage. account_id in deploy.config.json."
}

variable "zone_name" {
  type        = string
  description = "Cloudflare zone that holds app_hostname. zone_name in deploy.config.json."
}

variable "app_hostname" {
  type        = string
  description = "Custom domain of the Worker, guarded by Access. app_hostname in deploy.config.json for prod, dev_app_hostname for dev."
}

variable "alert_email" {
  type        = string
  description = "Address that receives every notification policy in notifications.tf. alert_email in deploy.config.json."
}

variable "usage_alert_limits" {
  type        = map(number)
  description = "billing_usage_alert threshold per Cloudflare product id. Defaults use the Workers Paid monthly included amounts. Storage and R2 amounts are the same on Workers Free and Workers Paid."
  default = {
    worker_requests                        = 10000000
    worker_standard_cpu_ms                 = 30000000
    worker_durable_objects_requests        = 1000000
    worker_durable_objects_duration        = 400000
    worker_durable_objects_stored_data     = 5000000000
    worker_durable_objects_storage_reads   = 1000000
    worker_durable_objects_storage_writes  = 1000000
    worker_durable_objects_storage_deletes = 1000000
    d1_rows_read                           = 25000000000
    d1_rows_written                        = 50000000
    d1_storage                             = 5000000000
    r2_storage                             = 10000000000
    r2_class_a_operations                  = 1000000
    r2_class_b_operations                  = 10000000
    queues_standard_operations             = 1000000
  }
}

variable "msoauth" {
  type = object({
    client_id     = string
    client_secret = string
  })
  description = "Microsoft Entra app that signs Outlook accounts in; both go to the Secrets Store, as MSOAUTH_CLIENT_ID and MSOAUTH_CLIENT_SECRET. msoauth in deploy.config.json; null turns Microsoft sign-in off."
  default     = null
  sensitive   = true
}

variable "classification" {
  type = object({
    preset   = string
    api_key  = string
    model    = optional(string)
    base_url = optional(string)
  })
  description = "Deployment default of the mail classifier for accounts without their own key; its key goes to the Secrets Store as CLASSIFICATION_DEFAULT_API_KEY, the rest to plain vars. Tofu drops an attribute this type leaves out, without an error. classification in deploy.secrets.json; null leaves classification off by default."
  default     = null
  sensitive   = true
}

variable "login_hostname" {
  type        = string
  description = "Custom domain of the login Worker, the OIDC identity provider Access trusts; no Access application may cover it. login_hostname in deploy.config.json for prod, dev_login_hostname for dev."
}

variable "email_sender" {
  type        = string
  description = "Address the login Worker sends invites and codes from; its domain becomes this stage's Email Sending subdomain. email_sender in deploy.config.json for prod, dev_email_sender for dev."
}
