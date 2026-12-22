# @cashscript/chaingraph-provider

A [CashScript](https://cashscript.org) network provider for [Chaingraph](https://chaingraph.cash), built on [`chaingraph-ts`](https://github.com/mr-zwets/chaingraph-ts).

It is a separate package, so that CashScript users who don't need Chaingraph don't install its GraphQL dependencies.

## Usage

```ts
import { Contract, Network } from 'cashscript';
import { ChaingraphNetworkProvider } from '@cashscript/chaingraph-provider';

const provider = new ChaingraphNetworkProvider(Network.MAINNET, 'https://gql.chaingraph.pat.mn/v1/graphql');
const contract = new Contract(artifact, args, { provider });
```

There is no default URL, so you choose which Chaingraph instance to trust. The network is used to select the right node, so a mainnet instance can't be used for chipnet by accident.

You can also pass your own `ChaingraphClient`, for example to add request headers or to select a node by name:

```ts
import { ChaingraphClient } from 'chaingraph-ts';

const client = new ChaingraphClient(url, { nodeName: 'my-chipnet-node' });
const provider = new ChaingraphNetworkProvider(Network.CHIPNET, client);
```

Use `provider.client` for your own GraphQL queries and subscriptions.
