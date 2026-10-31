import { ArgumentsHost, BadRequestException, HttpStatus } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { TallyException } from '../../tally/exceptions/tally.exceptions';

describe('AllExceptionsFilter', () => {
  function makeHost(response: Record<string, unknown>, request: Record<string, unknown> = {}) {
    return {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({ url: '/api/tally/vouchers', method: 'GET', ...request }),
      }),
    } as unknown as ArgumentsHost;
  }

  function makeResponse() {
    const response: {
      headersSent: boolean;
      writableEnded: boolean;
      status: jest.Mock;
      json: jest.Mock;
    } = {
      headersSent: false,
      writableEnded: false,
      status: jest.fn(),
      json: jest.fn(),
    };
    response.status.mockReturnValue(response);
    return response;
  }

  it('writes a structured error envelope for an ordinary exception', () => {
    const filter = new AllExceptionsFilter();
    const response = makeResponse();

    filter.catch(new BadRequestException('bad input'), makeHost(response));

    expect(response.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: HttpStatus.BAD_REQUEST, message: 'bad input' }),
    );
  });

  it('preserves a TallyException hint in the response body', () => {
    const filter = new AllExceptionsFilter();
    const response = makeResponse();
    const err = new TallyException(
      'Tally unreachable',
      HttpStatus.BAD_GATEWAY,
      "Is 'Act as Server' enabled?",
    );

    filter.catch(err, makeHost(response));

    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({ hint: "Is 'Act as Server' enabled?" }),
    );
  });

  it('does not attempt to write a response once headers have already been sent', () => {
    const filter = new AllExceptionsFilter();
    const response = makeResponse();
    response.headersSent = true;

    expect(() => filter.catch(new Error('late failure'), makeHost(response))).not.toThrow();
    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });

  it('does not attempt to write a response once the connection has already ended (client disconnected)', () => {
    const filter = new AllExceptionsFilter();
    const response = makeResponse();
    response.writableEnded = true;

    expect(() => filter.catch(new Error('client already gone'), makeHost(response))).not.toThrow();
    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });
});
