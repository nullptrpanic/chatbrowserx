import { Component, type ReactNode } from 'react';

interface PanelErrorBoundaryProps {
  readonly children: ReactNode;
}

interface PanelErrorBoundaryState {
  readonly hasError: boolean;
}

/** Prevents an uncaught render error in one message or view from blanking the Side Panel permanently. */
export class PanelErrorBoundary extends Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  override state: PanelErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PanelErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(): void {
    console.error('ChatBrowserX Side Panel failed to render.');
  }

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="panel-shell" role="alert" style={{ padding: '16px' }}>
        <p>ChatBrowserX encountered a display error.</p>
        <button
          type="button"
          className="secondary-button"
          onClick={() => this.setState({ hasError: false })}
        >
          Reload view
        </button>
      </div>
    );
  }
}
