# Security model

quellbot runs an AI agent against your code, so its safety rests on rules that code enforces rather than on the model behaving well. This page covers the invariants quellbot never breaks, the policy gate every push goes through, how credentials are stored and handed to runners, and how to report a vulnerability.
