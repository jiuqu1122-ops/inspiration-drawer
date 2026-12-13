import ReactDOM from "react-dom/client";
import { AppConfirmationHost } from './app/components/AppConfirmation';
import App from "./App";
import { AppRenderBoundary } from './app/components/AppRenderBoundary';
import "./index.css"; // 确保引了样式
import { installRendererDiagnostics } from './utils/rendererDiagnostics';
import { setPreferenceWarningHandler } from './utils/uiPreferences';
import { showAppToast } from './components/AppToastHost';

installRendererDiagnostics();
setPreferenceWarningHandler(() => showAppToast('本地存储空间不足或不可用，部分设置可能无法保留。重要的工作流请先导出。'));

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <AppRenderBoundary><App /><AppConfirmationHost /></AppRenderBoundary>
);
