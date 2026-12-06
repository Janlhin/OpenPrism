import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import "./theme.scss";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* 界面 i18n（2026-12-06）：Provider 在壳之上，登录页与应用共用同一份语言选择 */}
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
