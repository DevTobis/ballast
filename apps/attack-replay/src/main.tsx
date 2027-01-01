import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App.tsx";
import { record } from "./record.ts";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App record={record} />
  </StrictMode>,
);
