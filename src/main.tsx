import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import "./index.css";
import { applyTheme } from "./lib/theme";
import { loadChart } from "./lib/chartData";
import { loadInd, serverInputs } from "./lib/indicator";

applyTheme();

// fetch the current page's code chunk in parallel with the app shell instead of after it
// (React.lazy would otherwise only ask for it once the shell had rendered the route)
const PRELOAD: [string, () => Promise<unknown>][] = [
  ["/chartist-rs-scanner", () => import("./pages/ChartistScanner")],
  ["/portfolio-allocation", () => import("./pages/PortfolioAllocation")],
  ["/guidance-valuation", () => import("./pages/GuidanceValuation")],
  ["/trade-journal", () => import("./pages/TradeJournal")],
  ["/portfolio-charts", () => import("./pages/PortfolioCharts")],
  ["/technical-summary", () => import("./pages/TechSummary")],
];
PRELOAD.find(([prefix]) => location.pathname.startsWith(prefix))?.[1]().catch(() => {});

// a chart opened in its own tab: ask for its data now, alongside the app's (the page's defaults: weekly, 5 years)
const chartSymbol = location.pathname.match(/^\/portfolio-charts\/([^/]+)/)?.[1];
if (chartSymbol) loadChart(decodeURIComponent(chartSymbol), "5y", "w", serverInputs(loadInd().inputs)).catch(() => {});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>
);
