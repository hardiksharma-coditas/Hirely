// Response shapes of the M7 API (server/src/modules/dashboards). snake_case as in spec 07 §3.
import type { CandidateState, Role } from '../../../../shared/enums';

export interface ScheduleRound {
  round_id: string;
  round_number: number;
  round_status: 'SCHEDULED' | 'COMPLETED' | 'NO_SHOW' | 'CANCELLED';
  result: 'PASS' | 'FAIL' | 'HOLD' | null;
  start_time: string;
  end_time: string;
  candidate: { id: string; name: string; position: string; derived_state: CandidateState | null };
  interviewer: { id: string; name: string; active: boolean };
}

export interface TodayResponse {
  date: string;
  generated_at: string;
  rounds: ScheduleRound[];
  summary: { total: number; scheduled: number; completed: number; no_show: number; cancelled: number };
}

export interface StateCountsResponse {
  date: string;
  counts: Partial<Record<CandidateState, number>>;
  total: number;
}

export interface CohortCandidate {
  id: string;
  name: string;
  position: string;
  derived_state: CandidateState;
  next_round_start: string | null;
  checked_in_at: string | null;
  completed_at: string | null;
}

export interface GateRejection {
  verification_id: string;
  timestamp: string;
  candidate: { id: string; name: string; position: string };
  guard: { id: string; name: string };
  reason_code: string | null;
  reason: string | null;
  files_available: boolean;
  files_purged_at: string | null;
}

export interface GateRejectionsResponse {
  from: string;
  to: string;
  items: GateRejection[];
  next_cursor: string | null;
}

export interface RejectionFiles {
  live_photo_url: string | null;
  gate_id_url: string | null;
  registered_photo_url: string | null;
  registered_id_url: string | null;
  expires_at: string | null;
}

export interface AdminSummary {
  users: {
    by_role: Record<Role, { active: number; inactive: number }>;
    total_active: number;
    total_inactive: number;
    recent: Array<{ id: string; name: string; role: Role; active: boolean; created_at: string }>;
  };
  settings: {
    overstay_threshold_minutes: number;
    retention_days: number;
    email_sender: string | null;
    email_sender_name: string;
    timezone: string;
    campus_name: string;
    updated_at: string;
    updated_by: { id: string; name: string | null } | null;
  } | null;
  ops: {
    rounds_today: number;
    candidates_today: number;
    on_campus_now: number;
    done_still_on_campus: number;
    overstay_alerted_open: number;
    gate_rejections_today: number;
    gate_rejections_7d: number;
    last_purge_run_at: string | null;
    last_purge_files_deleted: number | null;
    last_purge_stale: boolean;
  };
  generated_at: string;
}

export interface AuditItem {
  id: string;
  timestamp: string;
  actor: { id: string; name: string | null; role: Role | null; active: boolean; email?: string | null } | null;
  action: string;
  action_label: string;
  entity: { type: string; id: string | null; label: string | null };
  candidate_id: string | null;
  summary: string;
  details: Record<string, unknown> | null;
  redacted: boolean;
}

export interface AuditListResponse {
  items: AuditItem[];
  next_cursor: string | null;
  prev_cursor: string | null;
  from: string;
  to: string;
}

export interface AuditFilterOptions {
  actions: Array<{ code: string; label: string }>;
  entity_types: string[];
  actors: Array<{ id: string; name: string; role: Role; active: boolean }>;
}
