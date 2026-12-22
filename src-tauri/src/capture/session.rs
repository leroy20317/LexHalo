//! Unique capture-session ownership. This module has no window, xcap, or IPC IO.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SessionId(pub u64);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct OverlayInstance(pub u64);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveSession {
    pub id: SessionId,
    pub worker_alive: bool,
    pub setting_up: bool,
    pub constructing: bool,
    pub overlay_open: bool,
    pub overlay_instance: Option<OverlayInstance>,
    pub cancelled: bool,
    pub outcome_emitted: bool,
    pub main_hidden: bool,
    pub pending: bool,
}

#[derive(Debug, Default)]
pub struct CaptureMachine {
    next: u64,
    pub current: Option<LiveSession>,
    cleanup_inflight: u32,
    leftovers: Vec<OverlayInstance>,
    pending_restore: Option<SessionId>,
    restore_inflight: u32,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Effects {
    pub restore_main: bool,
    pub close_overlay: bool,
    pub emit_result: bool,
    pub emit_cancelled: bool,
    pub session_id: Option<SessionId>,
}

impl CaptureMachine {
    pub fn begin(&mut self) -> Result<SessionId, String> {
        if self.busy() {
            return Err("已有采图任务，请等待当前任务结束".into());
        }
        self.next += 1;
        let id = SessionId(self.next);
        self.current = Some(LiveSession {
            id,
            worker_alive: true,
            setting_up: true,
            constructing: false,
            overlay_open: false,
            overlay_instance: None,
            cancelled: false,
            outcome_emitted: false,
            main_hidden: false,
            pending: false,
        });
        Ok(id)
    }

    pub fn busy(&self) -> bool {
        self.current.is_some()
            || self.cleanup_inflight > 0
            || self.restore_inflight > 0
            || self.pending_restore.is_some()
            || !self.leftovers.is_empty()
    }

    pub fn begin_cleanup(&mut self) {
        self.cleanup_inflight = self.cleanup_inflight.saturating_add(1);
    }

    pub fn end_cleanup(&mut self) {
        self.cleanup_inflight = self.cleanup_inflight.saturating_sub(1);
    }

    pub fn owns_hidden_main(&self, id: SessionId) -> bool {
        self.current
            .as_ref()
            .is_some_and(|session| session.id == id && session.main_hidden)
    }

    pub fn pending_restore(&self) -> Option<SessionId> {
        self.pending_restore
    }

    pub fn restore_inflight(&self) -> u32 {
        self.restore_inflight
    }

    pub fn can_restore_windows(&self, id: SessionId) -> bool {
        self.pending_restore == Some(id) || self.owns_hidden_main(id)
    }

    pub fn claim_restore(&mut self, id: SessionId) {
        if self.pending_restore.is_some() && self.pending_restore != Some(id) {
            return;
        }
        self.pending_restore = Some(id);
        self.restore_inflight = self.restore_inflight.saturating_add(1);
        self.begin_cleanup();
    }

    pub fn finish_restore(&mut self, id: SessionId) {
        self.complete_restore_io(id, false);
    }

    pub fn complete_restore_io(&mut self, id: SessionId, keep_retry: bool) {
        if self.pending_restore != Some(id) {
            return;
        }
        if self.restore_inflight > 0 {
            self.restore_inflight -= 1;
            self.end_cleanup();
        }
        if self.restore_inflight > 0 {
            return;
        }
        if !keep_retry {
            self.pending_restore = None;
        }
    }

    pub fn owns_overlay(&self, id: SessionId, instance: OverlayInstance) -> bool {
        self.current
            .as_ref()
            .is_some_and(|session| session.id == id && session.overlay_instance == Some(instance))
    }

    pub fn take_leftovers(&mut self) -> Vec<OverlayInstance> {
        std::mem::take(&mut self.leftovers)
    }

    pub fn push_leftover(&mut self, instance: OverlayInstance) {
        if !self.leftovers.contains(&instance) {
            self.leftovers.push(instance);
        }
    }

    pub fn mark_main_hidden(&mut self, id: SessionId) -> Result<(), String> {
        self.require_mut(id)?.main_hidden = true;
        Ok(())
    }

    pub fn hide_failed(&mut self, id: SessionId) {
        if self.is_current(id) {
            self.current = None;
        }
    }

    /// A finished worker may only retire itself. It never releases a newer session.
    pub fn worker_finished(&mut self, id: SessionId, succeeded: bool) -> Effects {
        let mut effects = Effects {
            session_id: Some(id),
            ..Effects::default()
        };
        let Some(session) = self.current.as_mut() else {
            return effects;
        };
        if session.id != id {
            return effects;
        }
        session.worker_alive = false;
        if session.cancelled || !succeeded {
            session.setting_up = false;
            session.pending = false;
            effects.restore_main = session.main_hidden;
            effects.close_overlay = session.overlay_instance.is_some();
        }
        self.retire_if_idle();
        effects
    }

    pub fn attach_overlay(
        &mut self,
        id: SessionId,
        instance: OverlayInstance,
    ) -> Result<(), String> {
        let session = self.require_mut(id)?;
        if session.cancelled {
            return Err("capture_cancelled".into());
        }
        session.pending = true;
        session.setting_up = false;
        session.overlay_open = true;
        session.overlay_instance = Some(instance);
        session.worker_alive = false;
        Ok(())
    }

    pub fn begin_construct(&mut self, id: SessionId) -> Result<(), String> {
        let session = self.require_mut(id)?;
        if session.cancelled {
            return Err("capture_cancelled".into());
        }
        session.constructing = true;
        Ok(())
    }

    pub fn confirm_open(&mut self, id: SessionId) {
        let Some(session) = self.current.as_mut() else {
            return;
        };
        if session.id != id {
            return;
        }
        session.constructing = false;
        session.setting_up = false;
        self.retire_if_idle();
    }

    pub fn reclaim_overlay(&mut self, id: SessionId, instance: OverlayInstance) {
        if let Some(session) = self.current.as_mut() {
            if session.id == id {
                session.overlay_instance = Some(instance);
                session.overlay_open = true;
                session.constructing = false;
                session.cancelled = true;
                return;
            }
        }
        self.push_leftover(instance);
    }

    pub fn overlay_configure_failed(
        &mut self,
        id: SessionId,
        instance: OverlayInstance,
        closed: bool,
    ) -> Effects {
        let mut effects = Effects {
            session_id: Some(id),
            ..Effects::default()
        };
        let Some(session) = self.current.as_mut() else {
            return effects;
        };
        if session.id != id {
            return effects;
        }
        session.pending = false;
        session.worker_alive = false;
        session.setting_up = false;
        session.constructing = false;
        if closed {
            session.overlay_open = false;
            session.overlay_instance = None;
            effects.restore_main = session.main_hidden;
        } else {
            session.overlay_open = true;
            session.overlay_instance = Some(instance);
        }
        self.retire_if_idle();
        effects
    }

    pub fn overlay_ok(
        &mut self,
        id: SessionId,
        instance: Option<OverlayInstance>,
    ) -> Result<Effects, String> {
        let session = self.current.as_ref().ok_or("capture_cancelled")?;
        if session.id != id {
            return Err("capture_cancelled".into());
        }
        if !Self::instance_matches(session, instance) {
            return Err("capture_cancelled".into());
        }
        if session.cancelled || session.outcome_emitted || !session.pending {
            return Err("capture_cancelled".into());
        }
        let session = self.current.as_mut().expect("checked");
        session.outcome_emitted = true;
        session.pending = false;
        Ok(Effects {
            restore_main: session.main_hidden,
            close_overlay: session.overlay_instance.is_some(),
            emit_result: true,
            session_id: Some(session.id),
            ..Effects::default()
        })
    }

    pub fn cancel(&mut self, id: Option<SessionId>, instance: Option<OverlayInstance>) -> Effects {
        let Some(session) = self.current.as_ref() else {
            return Effects::default();
        };
        if let Some(id) = id {
            if session.id != id {
                return Effects::default();
            }
        }
        if !Self::instance_matches(session, instance) {
            return Effects::default();
        }
        let idle = !session.worker_alive
            && !session.setting_up
            && !session.constructing
            && session.overlay_instance.is_none()
            && !session.main_hidden;
        if session.outcome_emitted && idle {
            return Effects::default();
        }
        let session = self.current.as_mut().expect("checked");
        session.cancelled = true;
        let emit = !session.outcome_emitted;
        session.outcome_emitted = true;
        session.pending = false;
        Effects {
            emit_cancelled: emit,
            session_id: Some(session.id),
            close_overlay: session.overlay_instance.is_some(),
            restore_main: session.main_hidden,
            ..Effects::default()
        }
    }

    pub fn overlay_destroyed(&mut self, instance: OverlayInstance) -> Effects {
        let Some(session) = self.current.as_ref() else {
            return Effects::default();
        };
        if session.overlay_instance != Some(instance) {
            return Effects::default();
        }
        if session.outcome_emitted {
            return Effects::default();
        }
        self.cancel(Some(session.id), Some(instance))
    }

    pub fn abandon_setup(&mut self, id: SessionId) -> Effects {
        if !self.is_current(id) {
            return Effects::default();
        }
        let session = self.current.as_mut().expect("checked");
        session.setting_up = false;
        session.constructing = false;
        session.worker_alive = false;
        session.pending = false;
        let effects = Effects {
            session_id: Some(id),
            close_overlay: session.overlay_instance.is_some(),
            restore_main: session.main_hidden,
            ..Effects::default()
        };
        self.retire_if_idle();
        effects
    }

    pub fn confirm_closed(&mut self, id: SessionId, instance: OverlayInstance) {
        let Some(session) = self.current.as_mut() else {
            return;
        };
        if session.id != id || session.overlay_instance != Some(instance) {
            return;
        }
        session.overlay_open = false;
        session.overlay_instance = None;
        self.retire_if_idle();
    }

    pub fn confirm_restored(&mut self, id: SessionId) {
        let Some(session) = self.current.as_mut() else {
            return;
        };
        if session.id != id {
            return;
        }
        session.main_hidden = false;
        self.retire_if_idle();
    }

    pub fn is_current(&self, id: SessionId) -> bool {
        self.current
            .as_ref()
            .is_some_and(|session| session.id == id)
    }

    pub fn current_id(&self) -> Option<SessionId> {
        self.current.as_ref().map(|session| session.id)
    }

    pub fn owns_pending(&self, id: SessionId) -> bool {
        self.current
            .as_ref()
            .is_some_and(|session| session.id == id && session.pending && !session.cancelled)
    }

    pub fn is_cancelled(&self, id: SessionId) -> bool {
        self.current
            .as_ref()
            .is_some_and(|session| session.id == id && session.cancelled)
    }

    fn retire_if_idle(&mut self) {
        let Some(session) = &self.current else {
            return;
        };
        if session.worker_alive
            || session.setting_up
            || session.constructing
            || session.overlay_open
            || session.overlay_instance.is_some()
            || session.main_hidden
        {
            return;
        }
        self.current = None;
    }

    fn require_mut(&mut self, id: SessionId) -> Result<&mut LiveSession, String> {
        let session = self
            .current
            .as_mut()
            .ok_or_else(|| "capture_cancelled".to_string())?;
        if session.id != id {
            return Err("capture_cancelled".into());
        }
        Ok(session)
    }

    fn instance_matches(session: &LiveSession, instance: Option<OverlayInstance>) -> bool {
        match (session.overlay_instance, instance) {
            (Some(expected), Some(got)) => expected == got,
            (_, None) => true,
            (None, Some(_)) => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close_and_restore(machine: &mut CaptureMachine, effects: &Effects) {
        let id = effects.session_id.expect("session");
        if effects.close_overlay {
            machine.confirm_closed(id, OverlayInstance(id.0));
        }
        if effects.restore_main {
            machine.confirm_restored(id);
        }
    }

    #[test]
    fn late_ok_from_cancelled_session_cannot_consume_new_session() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.mark_main_hidden(a).unwrap();
        machine.worker_finished(a, true);
        let overlay_a = OverlayInstance(a.0);
        machine.attach_overlay(a, overlay_a).unwrap();

        let cancelled = machine.cancel(Some(a), Some(overlay_a));
        assert!(cancelled.emit_cancelled);
        close_and_restore(&mut machine, &cancelled);
        assert!(machine.current.is_none());

        let b = machine.begin().unwrap();
        machine.mark_main_hidden(b).unwrap();
        machine.worker_finished(b, true);
        let overlay_b = OverlayInstance(b.0);
        machine.attach_overlay(b, overlay_b).unwrap();
        assert!(machine.owns_pending(b));

        assert_eq!(
            machine.overlay_ok(a, Some(overlay_a)).unwrap_err(),
            "capture_cancelled"
        );
        assert!(machine.owns_pending(b));
        assert_eq!(machine.current_id(), Some(b));
        assert!(machine.current.as_ref().unwrap().overlay_open);

        let stale_cancel = machine.cancel(Some(a), Some(overlay_a));
        assert!(!stale_cancel.emit_cancelled);
        assert!(!stale_cancel.restore_main);
        assert!(machine.owns_pending(b));

        let stale_destroy = machine.overlay_destroyed(overlay_a);
        assert!(!stale_destroy.emit_cancelled);
        assert_eq!(machine.current_id(), Some(b));
    }

    #[test]
    fn cancelled_worker_cannot_release_new_session_busy() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.mark_main_hidden(a).unwrap();
        assert!(machine.current.as_ref().unwrap().worker_alive);

        let cancelled = machine.cancel(Some(a), None);
        assert!(cancelled.restore_main);
        assert!(machine
            .current
            .as_ref()
            .is_some_and(|session| session.worker_alive && session.cancelled));
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        close_and_restore(&mut machine, &cancelled);
        assert!(machine
            .current
            .as_ref()
            .is_some_and(|session| session.worker_alive
                && session.cancelled
                && !session.main_hidden));

        let retired = machine.worker_finished(a, false);
        close_and_restore(&mut machine, &retired);
        assert!(!retired.restore_main);
        assert!(machine.current.is_none());

        let b = machine.begin().unwrap();
        machine.mark_main_hidden(b).unwrap();
        let stale = machine.worker_finished(a, false);
        assert!(!stale.restore_main);
        assert_eq!(machine.current_id(), Some(b));
        assert!(machine.current.as_ref().unwrap().worker_alive);
        assert!(machine.current.as_ref().unwrap().main_hidden);
    }

    #[test]
    fn leftover_overlay_after_failed_cleanup_still_owns_the_gate() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.mark_main_hidden(a).unwrap();
        machine.worker_finished(a, true);
        let instance = OverlayInstance(a.0);
        let effects = machine.overlay_configure_failed(a, instance, false);
        assert!(!effects.restore_main);
        assert!(machine.current.as_ref().unwrap().overlay_open);
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        let closed = machine.overlay_configure_failed(a, instance, true);
        close_and_restore(&mut machine, &closed);
        assert!(closed.restore_main);
        assert!(machine.current.is_none());
    }

    #[test]
    fn setup_occupies_the_gate_after_worker_success() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.mark_main_hidden(a).unwrap();
        machine.worker_finished(a, true);
        assert!(machine.current.as_ref().unwrap().setting_up);
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        machine.attach_overlay(a, OverlayInstance(a.0)).unwrap();
        assert!(!machine.current.as_ref().unwrap().setting_up);
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
    }

    #[test]
    fn close_failure_keeps_overlay_ownership_for_retry() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.mark_main_hidden(a).unwrap();
        machine.worker_finished(a, true);
        machine.attach_overlay(a, OverlayInstance(a.0)).unwrap();
        let effects = machine.cancel(Some(a), Some(OverlayInstance(a.0)));
        assert!(effects.close_overlay);
        assert!(machine.current.as_ref().unwrap().overlay_instance.is_some());
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        let retry = machine.cancel(Some(a), Some(OverlayInstance(a.0)));
        assert!(retry.close_overlay);
        assert!(!retry.emit_cancelled);
        close_and_restore(&mut machine, &retry);
        assert!(machine.current.is_none());
    }

    #[test]
    fn constructing_keeps_gate_after_vacuous_close() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.mark_main_hidden(a).unwrap();
        machine.worker_finished(a, true);
        machine.attach_overlay(a, OverlayInstance(a.0)).unwrap();
        machine.begin_construct(a).unwrap();
        let cancelled = machine.cancel(Some(a), Some(OverlayInstance(a.0)));
        close_and_restore(&mut machine, &cancelled);
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        assert!(machine.current.as_ref().unwrap().constructing);
        machine.reclaim_overlay(a, OverlayInstance(a.0));
        assert!(machine.current.as_ref().unwrap().overlay_instance.is_some());
        let retry = machine.cancel(Some(a), Some(OverlayInstance(a.0)));
        close_and_restore(&mut machine, &retry);
        assert!(machine.current.is_none());
    }

    #[test]
    fn leftover_overlay_blocks_begin_until_closed() {
        let mut machine = CaptureMachine::default();
        machine.push_leftover(OverlayInstance(9));
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        let leftovers = machine.take_leftovers();
        assert_eq!(leftovers, vec![OverlayInstance(9)]);
        assert!(machine.begin().is_ok());
    }

    #[test]
    fn inflight_cleanup_blocks_begin() {
        let mut machine = CaptureMachine::default();
        machine.begin_cleanup();
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        machine.end_cleanup();
        assert!(machine.begin().is_ok());
    }

    #[test]
    fn claimed_restore_blocks_begin_until_finished() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.claim_restore(a);
        machine.hide_failed(a);
        assert!(machine.current.is_none());
        assert_eq!(machine.pending_restore(), Some(a));
        assert!(machine.can_restore_windows(a));
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        machine.finish_restore(a);
        assert!(machine.pending_restore().is_none());
        assert!(machine.begin().is_ok());
    }

    #[test]
    fn overlapping_restore_claims_block_begin_until_last_finishes() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.claim_restore(a);
        machine.claim_restore(a);
        machine.hide_failed(a);
        assert_eq!(machine.restore_inflight(), 2);
        assert_eq!(machine.pending_restore(), Some(a));
        machine.finish_restore(a);
        assert_eq!(machine.restore_inflight(), 1);
        assert_eq!(machine.pending_restore(), Some(a));
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        machine.finish_restore(a);
        assert_eq!(machine.restore_inflight(), 0);
        assert!(machine.pending_restore().is_none());
        assert!(machine.begin().is_ok());
    }

    #[test]
    fn failed_last_restore_keeps_retry_ownership() {
        let mut machine = CaptureMachine::default();
        let a = machine.begin().unwrap();
        machine.claim_restore(a);
        machine.hide_failed(a);
        machine.complete_restore_io(a, true);
        assert_eq!(machine.restore_inflight(), 0);
        assert_eq!(machine.pending_restore(), Some(a));
        assert_eq!(
            machine.begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        machine.claim_restore(a);
        machine.finish_restore(a);
        assert!(machine.pending_restore().is_none());
        assert!(machine.begin().is_ok());
    }
}
