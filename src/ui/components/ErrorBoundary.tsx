import React from 'react';
import { Button, Card, Flex, Heading, Text } from '@radix-ui/themes';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // Keep failure diagnosable in devtools without crashing the Electron window.
    console.error('[UI ErrorBoundary]', error);
  }

  private handleRecover = () => {
    this.setState({ error: null });
  };

  private handleReload = () => {
    window.location.reload();
  };

  render(): React.ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    return (
      <main className="stage-shell stage-idle-bg no-drag" style={{ padding: 24 }}>
        <Card size="2" style={{ maxWidth: 380, width: '100%' }}>
          <Flex direction="column" align="center" gap="3" style={{ textAlign: 'center' }}>
            <AlertTriangle size={24} strokeWidth={1.75} color="var(--amber-10)" aria-hidden="true" />
            <Heading size="4" weight="medium">
              View interrupted
            </Heading>
            <Text size="2" color="gray">
              Something went wrong in the interface. Your audio settings remain safe.
            </Text>
            <Flex align="center" gap="2" mt="1">
              <Button
                size="2"
                variant="solid"
                color="teal"
                onClick={this.handleRecover}
                style={{ cursor: 'pointer' }}
              >
                <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
                Try again
              </Button>
              <Button
                size="2"
                variant="soft"
                color="gray"
                onClick={this.handleReload}
                style={{ cursor: 'pointer' }}
              >
                Reload
              </Button>
            </Flex>
          </Flex>
        </Card>
      </main>
    );
  }
}
