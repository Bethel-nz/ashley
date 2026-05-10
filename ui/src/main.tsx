import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

import "./styles/theme.css";
import "./styles/animations.css";
import "./styles/spinner.css";
import "./styles/text-shimmer.css";
import "./styles/collapsible.css";
import "./styles/dialog.css";
import "./styles/app.css";

createRoot(document.getElementById("root")!).render(<App />);
