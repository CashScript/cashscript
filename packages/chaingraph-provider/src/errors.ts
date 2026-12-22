import {
  NetworkProviderAbsoluteTimelockError,
  NetworkProviderMempoolConflictError,
  NetworkProviderMissingInputsError,
  NetworkProviderRelativeTimelockError,
  NetworkProviderTransactionAlreadySubmittedError,
} from 'cashscript';

// Chaingraph passes on the reject reason of the node it broadcasts through
const ERROR_PATTERNS = [
  {
    patterns: ['Missing inputs', 'missing-inputs', 'bad-txns-inputs-missingorspent', 'bad-txns-inputs-spent'],
    ErrorClass: NetworkProviderMissingInputsError,
  },
  { patterns: ['txn-mempool-conflict'], ErrorClass: NetworkProviderMempoolConflictError },
  {
    patterns: ['transaction already in block chain', 'txn-already-known', 'txn-already-in-mempool'],
    ErrorClass: NetworkProviderTransactionAlreadySubmittedError,
  },
  { patterns: ['bad-txns-nonfinal'], ErrorClass: NetworkProviderAbsoluteTimelockError },
  { patterns: ['non-BIP68-final'], ErrorClass: NetworkProviderRelativeTimelockError },
];

export function classifyBroadcastError(message: string): Error {
  const match = ERROR_PATTERNS.find(({ patterns }) => patterns.some((pattern) => message.includes(pattern)));
  return match ? new match.ErrorClass(message) : new Error(message);
}
