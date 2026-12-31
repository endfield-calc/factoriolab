import { HttpErrorResponse } from '@angular/common/http';
import { ErrorHandler, inject, Service } from '@angular/core';
import { Router } from '@angular/router';

import { ErrorInfo } from './error-info';

@Service()
export class LabErrorHandler implements ErrorHandler {
  private readonly router = inject(Router);

  handleError(error: unknown): void {
    // FetchBackend aborts its signal on teardown, even after a successful
    // response. A cancellation reaching the browser's global listener must
    // not navigate away from the plan. Keep HTTP failures and timeouts visible.
    if (error instanceof DOMException && error.name === 'AbortError') return;

    console.error(error);
    const info: ErrorInfo = { message: this.getMessage(error) };
    void this.router.navigate(['/error'], { info });
  }

  private getMessage(error: unknown): string | undefined {
    if (typeof error === 'string') return error;
    if (error instanceof Error || error instanceof HttpErrorResponse)
      return error.message;
    return undefined;
  }
}
