use std::fs;

use zed_extension_api::{self as zed, LanguageServerId, Result};

const PACKAGE_NAME: &str = "@intlayer/lsp";
const SERVER_PATH: &str = "node_modules/@intlayer/lsp/dist/esm/index.mjs";
const PROXY_NAME: &str = "intlayer-lsp-proxy.mjs";
const PROXY_SOURCE: &str = include_str!("../proxy.mjs");

struct IntlayerExtension {
    did_find_server: bool,
}

impl IntlayerExtension {
    fn server_exists(&self) -> bool {
        fs::metadata(SERVER_PATH).is_ok_and(|stat| stat.is_file())
    }

    fn server_script_path(&mut self, id: &LanguageServerId) -> Result<String> {
        if self.did_find_server && self.server_exists() {
            return Ok(SERVER_PATH.to_string());
        }

        zed::set_language_server_installation_status(
            id,
            &zed::LanguageServerInstallationStatus::CheckingForUpdate,
        );

        let version = zed::npm_package_latest_version(PACKAGE_NAME)?;
        if !self.server_exists()
            || zed::npm_package_installed_version(PACKAGE_NAME)?.as_ref() != Some(&version)
        {
            zed::set_language_server_installation_status(
                id,
                &zed::LanguageServerInstallationStatus::Downloading,
            );
            let result = zed::npm_install_package(PACKAGE_NAME, &version);
            if !self.server_exists() {
                return Err(result.err().unwrap_or_else(|| {
                    format!("installed {PACKAGE_NAME} but {SERVER_PATH} is missing")
                }));
            }
        }

        self.did_find_server = true;
        Ok(SERVER_PATH.to_string())
    }

    fn proxy_path(&self) -> Result<String> {
        let path = std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(PROXY_NAME);
        fs::write(&path, PROXY_SOURCE).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }
}

impl zed::Extension for IntlayerExtension {
    fn new() -> Self {
        Self {
            did_find_server: false,
        }
    }

    fn language_server_command(
        &mut self,
        id: &LanguageServerId,
        _worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        self.server_script_path(id)?;
        let proxy = self.proxy_path()?;

        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec![proxy, "--stdio".into()],
            env: Vec::new(),
        })
    }
}

zed::register_extension!(IntlayerExtension);
