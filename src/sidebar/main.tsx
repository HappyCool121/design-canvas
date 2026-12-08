import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../index.css";
import { SidebarApp } from "./SidebarApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SidebarApp />
  </StrictMode>,
);
