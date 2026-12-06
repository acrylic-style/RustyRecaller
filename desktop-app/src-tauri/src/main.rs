#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod collector;
mod lifecycle;
mod network;
mod mcp;
mod storage;

use tauri::Manager;

#[tauri::command]
fn local_device_name() -> Option<String> {
    std::env::var("COMPUTERNAME").ok().filter(|name| !name.trim().is_empty())
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            app.manage(storage::Storage::new(app.handle())?);
            app.manage(network::client()?);
            app.manage(mcp::Server::default());
            app.manage(collector::Collector::default());
            lifecycle::install_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            local_device_name,
            mcp::enable_mcp,
            mcp::disable_mcp,
            mcp::update_mcp_history,
            storage::restore_session,
            lifecycle::quit_app,
            lifecycle::autostart_enabled,
            lifecycle::set_autostart,
            collector::start_collection,
            collector::stop_collection,
            collector::drain_collection,
            network::api_request,
            storage::save_session,
            storage::save_ai_key,
            storage::load_ai_key,
            storage::logout,
            storage::collection_settings,
            storage::set_collection_settings,
            storage::saved_summaries,
            storage::save_summary,
            storage::delete_summary,
            storage::enqueue,
            storage::delete_events,
            storage::pending,
            storage::acknowledge,
            storage::cursor,
            storage::apply_page,
            storage::history_events,
            storage::list_screenshots,
            storage::save_screenshot,
            storage::read_screenshot,
            storage::delete_screenshots,
        ])
        .run(tauri::generate_context!())
        .expect("failed to run RustyRecaller");
}
