//! What Linux's and Windows's call watches share: which app a call is in, which windows can hold it, and whether a
//! window's tree is a call (Teams keeps its calendar and chat in windows shaped like the call's).

use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

/// what kind of window a call app has, from its id (detect.ts's names carry the app)
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Zoom,
    Teams,
    Meet,
    Signal,
}

pub fn kind(id: &str) -> Kind {
    let id = id.to_ascii_lowercase();
    if id.contains("zoom") {
        Kind::Zoom
    } else if id.contains("teams") {
        Kind::Teams
    } else if id.contains("signal") {
        Kind::Signal
    } else {
        Kind::Meet
    }
}

/// Signal Desktop draws its call inside its one window, beside every chat: the call's own part of the page, and the
/// button that ends it, by the classes Signal gives them (its source, ts/components/CallScreen)
pub const SIGNAL_CALL: &str = "module-calling__container";
pub const SIGNAL_HANGUP: &str = "CallControls__JoinLeaveButton--hangup";

/// whether an element carries a DOM class
pub fn has_class(n: &Value, class: &str) -> bool {
    n.get("c").and_then(Value::as_array).is_some_and(|c| c.iter().any(|x| x.as_str() == Some(class)))
}

/// The first element with a class, and all under it: Signal's call out of Signal's window, so that no chat, contact
/// list or message beside the call is ever copied out
pub fn part_with_class(tree: &Value, class: &str) -> Option<Value> {
    if has_class(tree, class) {
        return Some(tree.clone());
    }
    tree.get("k")?.as_array()?.iter().find_map(|k| part_with_class(k, class))
}

/// the controls only a call window has: the calendar and chat views have none
pub const CALL_CONTROLS: &[&str] = &["leave", "leave call", "hang up", "end call", "mute mic", "unmute mic", "close participants pane"];

/// A button's label without the shortcut it can carry: "Leave (Ctrl+Shift+H)" is "leave", as on the Mac (#83)
fn control_label(s: &str) -> String {
    let s = s.trim();
    let s = match (s.ends_with(')'), s.rfind('(')) {
        (true, Some(i)) => &s[..i],
        _ => s,
    };
    s.trim().to_ascii_lowercase()
}

/// Whether a tree has a call control: the calendar and chat views have no Leave or Mute, the call window always does.
/// Teams' hang-up button keeps its page id in every language, so that counts too, as on the Mac (#83).
pub fn is_call_tree(tree: &Value) -> bool {
    fn walk(n: &Value) -> bool {
        let Some(o) = n.as_object() else { return false };
        if o.get("i").and_then(Value::as_str) == Some("hangup-button") {
            return true;
        }
        // Signal's hang-up button, by its class: the same in every language
        if has_class(n, SIGNAL_HANGUP) {
            return true;
        }
        let role = o.get("r").and_then(Value::as_str).unwrap_or("");
        if matches!(role, "button" | "push button" | "toggle button" | "menu item") {
            for key in ["t", "d"] {
                if let Some(s) = o.get(key).and_then(Value::as_str) {
                    if CALL_CONTROLS.contains(&control_label(s).as_str()) {
                        return true;
                    }
                }
            }
        }
        o.get("k").and_then(Value::as_array).is_some_and(|kids| kids.iter().any(walk))
    }
    walk(tree)
}

/// Whether a window may hold the call: a browser only when its front tab is a Meet call, Zoom only a meeting, Teams
/// any window (its calendar and chat views look like the call's; is_call_tree tells them apart)
pub fn call_window(kind: Kind, title: &str) -> bool {
    match kind {
        // Signal has one window for everything; whether a call is in it is read from its tree
        Kind::Teams | Kind::Signal => true,
        Kind::Zoom => title.starts_with("Zoom Meeting") || title.starts_with("Zoom Webinar") || title == "Meeting",
        Kind::Meet => has_word(title, "meet"),
    }
}

/// "Meet - abc-defg-hij" has the word; "Meeting notes" does not
pub fn has_word(title: &str, word: &str) -> bool {
    title.split(|c: char| !c.is_alphanumeric()).any(|w| w.eq_ignore_ascii_case(word))
}

/// Which of the app's windows to read: the one that was the call last time, alone, while it is still open. Teams keeps
/// its big chat and calendar windows open beside the call, and reading every one each time made a German call's
/// reading take 10 s (#83). With no such window, all of them.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn to_read<T>(mut windows: Vec<(u64, T)>, last: Option<u64>) -> (Vec<(u64, T)>, bool) {
    match last.and_then(|h| windows.iter().position(|w| w.0 == h)) {
        Some(i) => (vec![windows.swap_remove(i)], true),
        None => (windows, false),
    }
}

/// What a reading of the window that was the call says about it
#[derive(Debug, PartialEq)]
pub enum Look {
    /// still the call
    Call,
    /// it did not answer in time: nothing can be told
    Slow,
    /// minimised or on another desktop: Yogurt must not take that for the call ending (#83)
    Hidden,
    /// open and in sight, with no call controls: the call is over
    Gone,
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn look(tree: Option<&Value>, out_of_sight: bool) -> Look {
    match tree {
        Some(t) if is_call_tree(t) => Look::Call,
        _ if out_of_sight => Look::Hidden,
        None => Look::Slow,
        Some(_) => Look::Gone,
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_kind_comes_from_the_id() {
        assert_eq!(kind("us.zoom.xos"), Kind::Zoom);
        assert_eq!(kind("zoom"), Kind::Zoom);
        assert_eq!(kind("com.microsoft.teams2"), Kind::Teams);
        assert_eq!(kind("teams-for-linux"), Kind::Teams);
        assert_eq!(kind("com.github.IsmaelMartinez.teams_for_linux"), Kind::Teams);
        assert_eq!(kind("com.google.Chrome"), Kind::Meet);
        assert_eq!(kind("firefox"), Kind::Meet);
        // Windows: the program's file name, lowercased
        assert_eq!(kind("zoom.exe"), Kind::Zoom);
        assert_eq!(kind("ms-teams.exe"), Kind::Teams);
        assert_eq!(kind("msedge.exe"), Kind::Meet);
        assert_eq!(kind("signal-desktop"), Kind::Signal);
        assert_eq!(kind("signal-desktop-beta"), Kind::Signal);
        assert_eq!(kind("org.signal.Signal"), Kind::Signal);
    }

    #[test]
    fn signals_call_is_cut_out_of_its_window_and_a_window_without_one_is_no_call() {
        let chats = json!({ "r": "frame", "k": [
            { "r": "list", "k": [{ "r": "list item", "t": "Ada: see you at five" }] },
            { "r": "section", "c": ["module-calling__container", "module-ongoing-call__container--direct"], "k": [
                { "r": "section", "c": ["CallControls__CallTitle"], "k": [{ "r": "static", "t": "Ada Lovelace" }] },
                { "r": "push button", "t": "Beenden", "c": ["CallControls__JoinLeaveButton", "CallControls__JoinLeaveButton--hangup"] },
            ] },
        ] });
        // the hang-up button is found by its class, whatever language its label is in
        assert!(is_call_tree(&chats));
        let call = part_with_class(&chats, SIGNAL_CALL).unwrap();
        assert!(is_call_tree(&call));
        let text = call.to_string();
        assert!(text.contains("Ada Lovelace"));
        assert!(!text.contains("see you at five"));
        // no call on screen: nothing is a call, and nothing is cut out
        let idle = json!({ "r": "frame", "k": [{ "r": "list", "k": [{ "r": "list item", "t": "Ada: see you at five" }] }] });
        assert!(!is_call_tree(&idle));
        assert!(part_with_class(&idle, SIGNAL_CALL).is_none());
        assert!(call_window(Kind::Signal, "Signal"));
        assert!(call_window(Kind::Signal, "Signal (3)"));
    }

    #[test]
    fn a_browser_window_is_a_call_only_with_the_word_meet() {
        assert!(call_window(Kind::Meet, "Meet - abc-defg-hij - Google Chrome"));
        assert!(call_window(Kind::Meet, "meet.google.com"));
        assert!(call_window(Kind::Meet, "Meet – abc-defg-hij and 1 more page - Work - Microsoft Edge"));
        assert!(!call_window(Kind::Meet, "Meeting notes - Google Chrome"));
        assert!(call_window(Kind::Zoom, "Zoom Meeting"));
        assert!(call_window(Kind::Zoom, "Meeting"));
        assert!(call_window(Kind::Zoom, "Zoom Webinar - 123"));
        assert!(!call_window(Kind::Zoom, "Zoom Workplace"));
    }

    #[test]
    fn only_a_tree_with_call_controls_is_a_call() {
        let call = json!({ "r": "frame", "k": [
            { "r": "static", "t": "Calendar | Meeting with Dana Smith | Microsoft Teams" },
            { "r": "button", "t": "Mute mic" },
            { "r": "button", "t": "Leave" }
        ] });
        assert!(is_call_tree(&call));
        let calendar = json!({ "r": "frame", "k": [
            { "r": "static", "t": "Calendar | Meeting with Dana Smith | Microsoft Teams" },
            { "r": "button", "t": "Go to today November 12, 2026" }
        ] });
        assert!(!is_call_tree(&calendar));
        assert!(!is_call_tree(&json!({})));
    }

    #[test]
    fn a_control_label_can_carry_its_shortcut() {
        // Teams on Windows names its buttons with the shortcut, as the Mac reader already allows (#83)
        let call = json!({ "r": "frame", "k": [{ "r": "button", "t": "Leave (Ctrl+Shift+H)" }] });
        assert!(is_call_tree(&call));
        let muted = json!({ "r": "frame", "k": [{ "r": "toggle button", "t": "Unmute mic (Ctrl+Shift+M)" }] });
        assert!(is_call_tree(&muted));
        assert!(!is_call_tree(&json!({ "r": "frame", "k": [{ "r": "button", "t": "Leave chat (Ctrl+Shift+L)" }] })));
    }

    #[test]
    fn the_last_call_window_is_read_alone_while_it_is_open() {
        let wins = vec![(1u64, "Chat | Microsoft Teams"), (2, "Anna, Jonas | Microsoft Teams"), (3, "Calendar | Microsoft Teams")];
        assert_eq!(to_read(wins.clone(), Some(2)), (vec![(2, "Anna, Jonas | Microsoft Teams")], true));
        // closed, or none yet: every window, top first
        assert_eq!(to_read(wins.clone(), Some(9)), (wins.clone(), false));
        assert_eq!(to_read(wins.clone(), None), (wins, false));
    }

    #[test]
    fn a_minimised_call_window_is_hidden_not_gone() {
        let call = json!({ "r": "frame", "k": [{ "r": "button", "t": "Leave", "i": "hangup-button" }] });
        let after = json!({ "r": "frame", "k": [{ "r": "button", "t": "Rejoin" }] });
        assert_eq!(look(Some(&call), false), Look::Call);
        assert_eq!(look(Some(&call), true), Look::Call);
        assert_eq!(look(Some(&after), true), Look::Hidden);
        assert_eq!(look(None, true), Look::Hidden);
        assert_eq!(look(None, false), Look::Slow);
        assert_eq!(look(Some(&after), false), Look::Gone);
    }

    #[test]
    fn the_hang_up_id_is_a_call_in_any_language() {
        // Teams in Portuguese labels Leave "Sair": its page id stays "hangup-button", as the Mac reader matches (#83)
        let call = json!({ "r": "frame", "k": [{ "r": "button", "t": "Sair (Ctrl+Shift+H)", "i": "hangup-button" }] });
        assert!(is_call_tree(&call));
        assert!(!is_call_tree(&json!({ "r": "frame", "k": [{ "r": "button", "t": "Sair", "i": "leave-chat-button" }] })));
    }
}
