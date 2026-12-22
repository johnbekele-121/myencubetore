import { BrowserRouter } from "react-router-dom";
import { ToastProvider } from "@mye/ui";
import { AppRoutes } from "./routes";

export function App() {
  return (
    <ToastProvider>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </ToastProvider>
  );
}
