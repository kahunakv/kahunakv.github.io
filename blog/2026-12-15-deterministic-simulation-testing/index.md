---
slug: deterministic-simulation-testing
title: "How Kahuna Tests a Crash at the Worst Possible Moment"
description: "A simulated crash blocked account reads for more than five minutes. How deterministic simulation testing helped us find the bug, verify the fix, and scale up testing in Kahuna."
authors: [andresgutierrez]
tags: [kahuna, testing, distributed-systems, transactions]
---

# How Kahuna Tests a Crash at the Worst Possible Moment

In one of our tests, a money transfer failed. The database confirmed that it had canceled the transfer. Then we tried to read the two balances.

We tried once a second. More than five minutes passed on the database's clock before we could read both accounts together. Our test was supposed to tell us whether money could disappear during a transfer. Instead, it showed us that the app couldn't get a total at all.

That discovery came from a new way we test [Kahuna](https://github.com/kahunakv/kahuna), our open-source software for storing data and coordinating work across computers. It's called **deterministic simulation testing**, or **DST**. It lets us run several copies of Kahuna on one machine, control the clock they share, and interrupt a conversation between them at a chosen moment.

<!-- truncate -->

## How deterministic simulation testing works

In a distributed system, several computers cooperate to finish a job. The order in which things happen can change the outcome, even when the computers run the same code and receive the same request.

Suppose a banking app sends a transfer and waits one second for confirmation. If it hears nothing by then, it asks the bank to finish the same transfer again. The bank processes the first request in half a second. We can run this experiment twice and vary only the delivery time of the confirmation.

| When the confirmation arrives | What the app does |
| --- | --- |
| After 0.975 seconds | It shows the customer a receipt. |
| After 1.025 seconds | It has already sent a second request by the time the first confirmation arrives. |

Fifty extra milliseconds of network delay gave the bank two requests for one transfer. In both runs, we want to check that the customer was charged exactly once.

**Simulation** gives the test control over the surroundings of the software. The real database code handles the transfer. When it sends a message, the simulator can hold that message until a chosen time. When the code asks what time it is, the simulator supplies the answer. That lets us put the confirmation on either side of the deadline deliberately.

**Deterministic** means that starting from the same state and making the same choices leads to the same sequence of events. A fully deterministic simulator even controls which piece of work runs next when several are ready. If a test fails overnight, a developer can repeat the run in the morning, pause before the second request, and inspect what the bank recorded about the first one.

The choices can be random and repeatable. Think of shuffling a deck of cards and writing down the order. You can deal that same hand again to investigate a surprising result, or shuffle again to explore a new one.

## FoundationDB's influence

The team behind FoundationDB, an open-source distributed database, [helped popularize deterministic simulation testing](https://serviceweaver.dev/blog/testing.html). Their [simulator](https://apple.github.io/foundationdb/testing.html#simulation) runs a group of database servers, called a **cluster**, on a single thread. That means the simulator can decide which server gets to take the next step, even when many servers appear to be working at once.

One experiment the team describes cuts network connections one at a time, then restores them in a different order. During recovery, two servers might be able to talk to each other while a third remains cut off. Replaying the order lets engineers examine what each server knew when it made a decision.

Kahuna can replay a plan of operations and failures and control how time advances. Work within a step can finish in a different order on the next run. That difference from FoundationDB affects how we investigate a failure.

## A transfer with two correct answers

Our five-minute wait came from a different experiment. We wanted to know what happens to the balances when a transfer is interrupted.

Suppose Ana and Ben each have 100 dollars. Ana sends Ben 10 dollars. A banking app needs to make two changes together. It subtracts 10 dollars from Ana's balance and adds the same amount to Ben's. A group of changes that must succeed or fail together is called a **transaction**.

| What the app sees when it reads both accounts together | Ana | Ben | Total |
| --- | ---: | ---: | ---: |
| Before the transfer, or if it's canceled | $100 | $100 | $200 |
| After a successful transfer | $90 | $110 | $200 |
| Only the withdrawal went through | $90 | $100 | $190 |
| Only the deposit went through | $100 | $110 | $210 |

The first two rows are valid. The last two are bugs. We can turn that observation into a rule the computer checks automatically. Whenever the app reads both balances together, the total must be $200. Programmers call a rule that must always hold an **invariant**.

That rule alone would pass even if all reads failed. So our simulator also requires a successful final read after it repairs the failures it introduced. When that check failed, we built a smaller experiment to measure how long the accounts stayed blocked.

## The difference between losing a request and losing its reply

Kahuna can spread the work across several computers. Each running copy of Kahuna is called a **node**. In our test, different nodes were responsible for the two accounts. One node, the **coordinator**, was in charge of getting the transfer finished.

When you send a message and get no answer, you can't tell whether your message reached the recipient. They might have done exactly what you asked before the connection broke.

The simulator lets us choose which message to lose. To isolate the bug, we let the request through and dropped the reply.

1. The coordinator asks the other node to reserve Ben's account for the transfer. That way, a second transfer can't overwrite the balance before the first transfer finishes.
2. The other node reserves the account and sends back a confirmation. **The simulator discards the confirmation.** Losing the reply leaves the reservation intact.
3. The coordinator tells the app to try again. We crash the coordinator and restart it.
4. The app tries again through another node. Kahuna records that the transfer was canceled and tells the app.
5. We try to read both balances. The reservation on the surviving node blocks the read.

Crash the coordinator a little earlier and there may be no reservation to clean up. Let the coordinator finish and it can clean up after itself. We needed the narrow interval in between. With a real cluster, we could spend a long time restarting machines and missing it.

## Getting the account back safely

Releasing a reservation as soon as a computer goes quiet is risky. The coordinator might be working on the transfer, or a message to complete it might already be on its way.

Kahuna records the final decision for a transfer like this one. The node holding the reservation had no way to look up that decision. It waited five and a half minutes for the reservation to expire.

Kahuna now saves the location of the record alongside the reservation. When the reservation blocks another request, the node holding it checks whether any node is managing the transfer. If all nodes say no, it looks up the decision.

In our example, the record says the transfer was canceled. That decision prevents a late message from completing it. The node can safely release the reservation. If a node is unreachable or the decision is uncertain, the node leaves the reservation in place.

In the original experiment, the reservation blocked reads for **330.6 simulated seconds**. We ran the [same scenario](https://github.com/kahunakv/kahuna/blob/main/Kahuna.Server.Tests/TestSimulationAbandonedCommit.cs) again with the fix while writing this post.

| Time on the cluster clock after restart | What happened |
| --- | --- |
| 0.025 seconds | Kahuna confirmed the transfer was canceled. |
| 0.025 seconds | The first attempt to read both accounts failed. |
| 3.025 seconds | The app successfully read both accounts together. |

We also tried the same crash without having the app retry the transfer. We could read both balances again **three seconds after restart**.

## The simulated cluster

The [simulator](https://github.com/kahunakv/kahuna/tree/main/Kahuna.Server.Tests/Simulation) starts three copies of Kahuna in one program. They use Kahuna's production code to process transactions and keep copies of the data in agreement. We control three parts of their surroundings.

| What we control | An experiment we can run |
| --- | --- |
| The clock | Move time forward until an app reaches its deadline, or make one node's clock run ahead of the others. |
| The network | Let a request through, drop its reply, then deliver a duplicate request. |
| Storage | Fill a disk or restart a crashed node with only the data that survived the crash. |

By default, each step moves the cluster's clock forward by 25 milliseconds. The simulator triggers timers and delivers messages. After the nodes process that work, the simulator checks rules about their state. Forty steps advance the cluster by one second. A timer set for one second fires after those forty steps, however long they take on the machine running the test.

We also record what each app asked for and what answer it received. This lets us check things a final balance alone could miss. For instance, if two customers were both issued ticket number 42, looking at the ticket counter at closing time wouldn't tell us. The record of answers would.

## From a random experiment to a repeatable test

The first sign of trouble came from a much busier experiment. We had given the simulator a set of actions to choose from. It can mix ordinary operations such as transfers with failures such as a slow disk. A number called a **seed** guides the choices. Change the seed and we get a different experiment. The simulator also repairs the faults it introduces so we can see whether the cluster recovers.

When an experiment fails, we save two things. The **plan** lists the actions we asked for. The **journal** describes what happened.

Because the order of work within a step can vary, a plan that failed once might pass on replay. The journal may be our only record of the failure. The automated search tries a failed plan three more times and counts how often the same failure comes back.

When a failure repeats, the simulator tries removing actions and running the shorter plan. If the same check fails again, we have less to investigate. Eventually we can turn what we learned into a focused test. The [saved plan for the transfer bug](https://github.com/kahunakv/kahuna/blob/main/Kahuna.Server.Tests/Simulation/Regressions/coordinator-crash-after-the-claim.plan.txt) now has an instruction to crash the coordinator as soon as it has secured the reservations. We run that plan each time we push code to the repository.

## Two more surprises

**A ten-second wait lasted 16.525 seconds.** In one experiment, an app asked Kahuna to read a value while a change to that value was pending. After ten simulated seconds the app signaled that it had given up. The signal didn't reach the part of Kahuna waiting for the value. That code waited until its local deadline expired. We now pass the cancellation signal down to the waiting code. A [new test](https://github.com/kahunakv/kahuna/blob/main/Kahuna.Server.Tests/TestSimulatedInterNodeTransport.cs) gives the app a two-second deadline. In our run the blocked reads stopped at exactly two simulated seconds on all three nodes.

**Two apps appeared to hold the same lock.** A lock gives one app at a time the right to use a shared resource. In this case, one app asked for the lock again while a request to release it was in progress. The server confirmed that the app held the lock. It then processed the release before granting the lock to someone else. That order was valid. The code checking the results had overlooked the release because it started before the confirmation arrived. We [fixed the checker](https://github.com/kahunakv/kahuna/commit/383821a6) and tested it against both valid histories and genuine conflicts.

## A path to thousands of testing hours

We can now ask for another thousand experiments by changing a number. Each one starts a fresh cluster in the test program. The simulator checks the results automatically. We can leave the search running overnight and investigate the failures in the morning.

Our [nightly search](https://github.com/kahunakv/kahuna/blob/main/.github/workflows/dst-nightly.yml) defaults to 40 plans of 80 actions each. That's 3,200 planned actions a night, with fresh seeds each time. Some nights we draw from the full set of actions. On others we narrow the selection so the same kinds of events happen together more often.

There's a difference between the time the cluster experiences and the time we spend running a test. In one local run, we dropped replies for **60 simulated seconds** while the app tried to finish a transfer every five seconds. After 12 attempts we let replies through and the transfer succeeded. The entire test took **about 33 real seconds**. A busy cluster can take much longer to work through those same 60 seconds.

A larger search gives us two ways to count testing hours.

- **Run independent searches side by side.** Give 20 machines different seeds and run each for five hours a night. Over 20 nights, that's 20 × 5 × 20 = **2,000 hours of test execution**. It takes five hours each night because the machines work at the same time.
- **Add up the time on the simulated clocks.** If 12,000 experiments each cover ten minutes on the cluster's clock, that's **2,000 simulated cluster-hours**. We count each minute once, even though three nodes experienced it.

Both figures are projections. They measure different things, so we wouldn't add them together. To report how many simulated hours a search covered, we'd add up how far each cluster's clock advanced. The number of actions alone can't tell us that.

Tests on real machines tell us how actual disks and networks behave. What simulation gives us is a choice about how to spend our testing time. We can spend an hour exploring what happens when a reply goes missing at different points in a transfer. On a healthy network we might see all the replies arrive on time.

The next time we change how Kahuna handles a transfer, we'll crash the coordinator at that same awkward moment. We'll check that Ana and Ben can read their balances and that the total is $200.
