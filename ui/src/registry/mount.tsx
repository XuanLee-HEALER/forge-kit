import { AlertCircle, RotateCw } from "../icons";
import { Component, type ReactNode } from "react";
import { useState } from "react";
import type { ModuleProps, UiModule } from "./types";

class ErrorBoundary extends Component<
  { children: ReactNode; title: string; retry: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  componentDidCatch() {
    this.setState({ failed: true });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="failure" role="alert">
        <AlertCircle size={17} />
        <span>无法显示{this.props.title}。</span>
        <button className="control" type="button" onClick={this.props.retry}>
          <RotateCw size={14} />
          重试
        </button>
      </div>
    );
  }
}

/** Mount registered modules independently so rendering failures cannot take down their siblings. */
export function ModuleMount({ entry, props }: { entry: UiModule; props: ModuleProps }) {
  const [attempt, setAttempt] = useState(0);
  if (entry.lazy && !props.open) return null;
  const Module = entry.component;
  return (
    <ErrorBoundary key={attempt} title={entry.title} retry={() => setAttempt((count) => count + 1)}>
      <Module {...props} />
    </ErrorBoundary>
  );
}
