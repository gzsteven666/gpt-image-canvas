# Database Schema

Generated documentation for the SQLite schema defined in `apps/api/src/infrastructure/schema.ts`.

Last reviewed: 2026-05-11.

## `projects`

Stores the saved tldraw project snapshot.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `name` | text | Required project name. |
| `snapshot_json` | text | Required serialized project snapshot. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `assets`

Stores generated and reference asset metadata.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `file_name` | text | Required stored filename. |
| `relative_path` | text | Required path relative to `DATA_DIR`. |
| `mime_type` | text | Required asset MIME type. |
| `width` | integer | Required image width. |
| `height` | integer | Required image height. |
| `cloud_provider` | text | Optional cloud provider ID. |
| `cloud_bucket` | text | Optional cloud bucket. |
| `cloud_region` | text | Optional cloud region. |
| `cloud_object_key` | text | Optional object key. |
| `cloud_status` | text | Optional cloud upload status. |
| `cloud_error` | text | Optional cloud upload error. |
| `cloud_uploaded_at` | text | Optional upload timestamp. |
| `cloud_etag` | text | Optional cloud ETag. |
| `cloud_request_id` | text | Optional cloud request ID. |
| `cloud_endpoint` | text | Optional S3-compatible endpoint used for fallback reads. |
| `cloud_force_path_style` | integer | Optional S3-compatible path-style flag. |
| `created_at` | text | Required ISO timestamp. |

## `storage_configs`

Stores optional Tencent Cloud COS or S3-compatible backup configuration.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `provider` | text | Required storage provider. |
| `enabled` | integer | Required boolean flag stored as integer. |
| `secret_id` | text | Optional COS SecretId or S3 access key ID. |
| `secret_key` | text | Optional COS SecretKey or S3 secret access key. |
| `bucket` | text | Optional bucket. |
| `region` | text | Optional region. |
| `key_prefix` | text | Optional object key prefix. |
| `endpoint_mode` | text | Optional S3 endpoint mode (`r2-account` or `custom`). |
| `account_id` | text | Optional Cloudflare R2 Account ID. |
| `endpoint` | text | Optional S3-compatible endpoint URL. |
| `force_path_style` | integer | Optional S3-compatible path-style flag. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `provider_configs`

Stores image provider source order and local OpenAI-compatible settings.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `label` | text | Display name for a named custom provider. Existing `active` row stays unnamed. |
| `source_order_json` | text | Priority order on `active`. Named rows have a stable `custom-<UUID>` ID and an empty list. |
| `local_api_key` | text | Optional local API key. |
| `local_base_url` | text | Optional OpenAI-compatible base URL. |
| `local_model` | text | Optional image model. |
| `local_timeout_ms` | integer | Optional image timeout in milliseconds. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `agent_llm_configs`

Stores Agent planning model configuration.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `api_key` | text | Optional Agent LLM API key. |
| `base_url` | text | Required OpenAI-compatible base URL. |
| `model` | text | Required planning model. |
| `timeout_ms` | integer | Required timeout in milliseconds. |
| `supports_vision` | integer | Required boolean flag stored as integer. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `agent_skills`

Stores local-first Agent planning skills, including built-in seeded skills and user-created/imported skills.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `slug` | text | Required stable skill slug; unique index. |
| `name` | text | Required display name. |
| `description` | text | Required summary shown in the Skill Library. |
| `version` | text | Optional skill version. |
| `source` | text | Optional source URL or source note. |
| `enabled` | integer | Required boolean flag stored as integer. |
| `built_in` | integer | Required boolean flag for seeded skills. |
| `is_required` | integer | Required boolean flag; required skills cannot be disabled. |
| `trigger_mode` | text | Required trigger mode (`always` or `auto`). |
| `trigger_keywords_json` | text | Required serialized keyword array for user-defined auto triggers. |
| `files_json` | text | Required serialized map of `SKILL.md` and optional `references/**` text files. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `agent_conversations`

Stores local Agent conversation history and resumable context snapshots.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `title` | text | Required conversation title shown in history. |
| `messages_json` | text | Required serialized Agent transcript and optional benchmark trace payload. |
| `context_json` | text | Required serialized resumable Agent context. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp; indexed for latest-first history. |

## `codex_oauth_tokens`

Stores local Codex OAuth session state.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `access_token` | text | Optional access token. |
| `refresh_token` | text | Optional refresh token. |
| `id_token` | text | Optional ID token. |
| `email` | text | Optional account email. |
| `account_id` | text | Optional account ID. |
| `expires_at` | text | Optional token expiry timestamp. |
| `refreshed_at` | text | Optional refresh timestamp. |
| `unavailable_at` | text | Optional unavailable timestamp. |
| `unavailable_reason` | text | Optional unavailable reason. |
| `created_at` | text | Required ISO timestamp. |
| `updated_at` | text | Required ISO timestamp. |

## `generation_queue_settings`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | Single row with ID 1. |
| `concurrency` | integer | Maximum concurrent image requests across providers. Range 1 to 4, initially 2. |

## `generation_records`

Stores one generation request and its overall status.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `mode` | text | Required generation mode. |
| `prompt` | text | Required user prompt. |
| `effective_prompt` | text | Required prompt after preset composition. |
| `preset_id` | text | Required style preset ID. |
| `width` | integer | Required output width. |
| `height` | integer | Required output height. |
| `quality` | text | Required image quality. |
| `model` | text | Optional image model. |
| `provider_source_id` | text | Optional image provider source ID. |
| `provider_label` | text | Optional image provider display name. |
| `output_format` | text | Required output format. |
| `count` | integer | Required requested output count. |
| `status` | text | Required generation status. |
| `error` | text | Optional generation error. |
| `reference_asset_id` | text | Optional legacy reference to `assets.id`. |
| `created_at` | text | Required ISO timestamp. |
| `started_at` | text | ISO timestamp of the first image request. Null for queued or legacy records. |
| `completed_at` | text | ISO timestamp of the terminal transition, including cancellation or interruption. Nullable for legacy records. |
| `deleted_slots` | integer | Bit mask of successful slots removed during a running task. Recovery skips these slots. |

## `generation_masks`

Only masked edits have a row. The history API returns `hasMask` without loading the PNG.

| Column | Type | Notes |
| --- | --- | --- |
| `generation_id` | text | Primary key. References `generation_records.id` with cascade delete. |
| `png` | blob | Required PNG under 4 MiB. Fully transparent pixels mark the edit region. |

## `generation_outputs`

Stores individual output status and asset linkage for a generation.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text | Primary key. |
| `generation_id` | text | Required reference to `generation_records.id`; cascades on delete. |
| `output_index` | integer | Zero-based slot, unique within the generation. Deletion leaves gaps. Legacy rows use creation time, then rowid. |
| `status` | text | Required output status. |
| `asset_id` | text | Optional reference to `assets.id`. |
| `error` | text | Optional output error. |
| `created_at` | text | Required ISO timestamp. |

## `generation_reference_assets`

Stores multiple reference assets used by one generation.

| Column | Type | Notes |
| --- | --- | --- |
| `generation_id` | text | Required reference to `generation_records.id`; cascades on delete. |
| `asset_id` | text | Required reference to `assets.id`. |
| `position` | integer | Required reference ordering. |
| `created_at` | text | Required ISO timestamp. |

## `reference_origins`

When an output is deleted, this table links its asset to the generating record only if another generation references the asset and the record has input images. The gallery reads parent asset IDs from the existing references. Older deletions have no backfill.

| Column | Type | Notes |
| --- | --- | --- |
| `asset_id` | text | Primary key. References `assets.id` with cascade delete. |
| `generation_id` | text | Required reference to `generation_records.id` with cascade delete. |

## Relations

- `generation_records` has many `generation_outputs`.
- `generation_records` has at most one `generation_masks` row.
- `generation_records` has many `generation_reference_assets`.
- `generation_records.reference_asset_id` optionally references `assets.id`.
- `generation_outputs.generation_id` references `generation_records.id` with cascade delete.
- `generation_outputs.asset_id` optionally references `assets.id`.
- `generation_reference_assets.generation_id` references `generation_records.id` with cascade delete.
- `generation_reference_assets.asset_id` references `assets.id`.

