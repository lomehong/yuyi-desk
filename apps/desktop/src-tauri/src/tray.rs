use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

pub fn should_reveal_main_window(is_visible: bool, is_minimized: bool) -> bool {
    !is_visible || is_minimized
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

fn toggle_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let reveal = should_reveal_main_window(
        window.is_visible().unwrap_or(false),
        window.is_minimized().unwrap_or(false),
    );
    if reveal {
        show_main_window(app);
    } else {
        hide_main_window(app);
    }
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示御驿", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏窗口", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出御驿", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &separator, &quit])?;
    let icon = app
        .default_window_icon()
        .expect("Yuyi Desk requires a window icon")
        .clone();

    TrayIconBuilder::new()
        .icon(icon)
        .tooltip("御驿 Yuyi Desk")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main_window(app),
            "hide" => hide_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                toggle_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::should_reveal_main_window;

    #[test]
    fn reveals_a_hidden_window() {
        assert!(should_reveal_main_window(false, false));
    }

    #[test]
    fn reveals_a_minimized_window() {
        assert!(should_reveal_main_window(true, true));
    }

    #[test]
    fn hides_a_visible_window() {
        assert!(!should_reveal_main_window(true, false));
    }
}
