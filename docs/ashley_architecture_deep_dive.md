# Ashley: Autonomous Cognitive Proxy Architecture

Ashley is not a standard prompt-and-response LLM wrapper. She is a **lifelong-learning, on-device autonomous proxy** built upon a neuro-symbolic architecture. She is designed to continuously internalize a specific user's problem-solving style, calculate the epistemic uncertainty of her own predictions, and safely execute complex, multi-step tasks.

The system is fundamentally divided into two isolated processes:
1. **`ashley-core` (The State Engine):** A Rust daemon that owns all persistent memory (Aurora DB, Memvid), the vision pipeline, and the mathematical decision engines (EU Gatekeeper, SWAG/ACI). It speaks only via a Unix socket.
2. **`ashley-agent` (The Reasoning Engine):** A stateless TypeScript/Bun process that manages the LLM loops, tool routing, case-based planning, and dynamic prompt assembly. 

This strict separation ensures that the complex, fragile neural reasoning of the agent can crash, restart, or be entirely replaced without ever corrupting the mathematically rigid, long-term memory of the user.

---

### 1. Calibrated Autonomy: The EU Gatekeeper
Before Ashley takes any proactive action (e.g., executing a background task, sending an idle notification), she passes the proposed action through the **Expected Utility (EU) Gatekeeper**. 

Rather than relying on an LLM to guess if an interruption is acceptable, Ashley uses a **micro-scale neural network (735 parameters)** written in Rust (`eu/perceptron.rs`). To solve the critical problem of overconfidence in out-of-distribution (OOD) scenarios, this network implements **SWA-Gaussian (SWAG)** combined with **Adaptive Conformal Inference (ACI)**.

*   **Exact Dense Covariance (SWAG):** Because the network is so small, Ashley maintains an exact, full covariance matrix of the loss landscape (~2.1 MB). She uses Cholesky decomposition and Welford's online algorithm to sample from the posterior, giving her an exact, mathematically sound estimate of her own **epistemic uncertainty**.
*   **Adaptive Conformal Prediction:** The model's output is wrapped in an ACI layer. If the user's behavior suddenly shifts (e.g., going on vacation), the ACI instantly detects residual errors and balloons the confidence interval, stripping Ashley of her autonomy until she learns the new pattern.

This resolves into a rigorous **4-Tier Graduated Autonomy Spectrum**:
1.  **High Confidence (Tight Interval):** Silent execution. Ashley executes workflows invisibly in the background.
2.  **Medium Confidence:** Execute but notify. Ashley performs the action but generates an asynchronous "shadow" notification for post-hoc auditing.
3.  **Low Confidence:** Halt and stage. Ashley stages the API calls but explicitly asks for user verification, surfacing the specific variable causing the uncertainty.
4.  **Zero Confidence (Exploding Variance):** Pure information state. Ashley refuses to act or propose a plan, defaulting safely to a reactive state.

---

### 2. Computational Theory of Mind (ToM)
To operate as a true proxy, Ashley does not just track what you click; she deduces *why* you click it. She maintains a **Computational Theory of Mind** using a minimal representational framework mapped to a shadow Belief-Desire-Intention (BDI) ontology inside Aurora.

*   **State-Space vs. Epistemic Overlay:** Ashley stores objective reality (State-Space) separate from what she thinks *you* know (Epistemic Overlay). If a server crashes, Ashley tracks whether she has informed you yet. If she hasn't, she knows you hold a false belief about the server's stability, allowing her to preemptively correct your context before executing a command.
*   **Continuous CODA Updating:** As Ashley observes your behavior, she updates her understanding of your cognitive traits (e.g., Risk Tolerance, Competence) using Continuous Opinions and Discrete Actions (CODA) log-odds updating. Extreme traits (like a strict aversion to unverified code) mathematically "explode" into non-negotiable operational rules, while transient errors are recognized as heuristic shortcuts caused by high cognitive load.

---

### 3. Agentic Planning & Style Transfer
Ashley replaces traditional zero-shot LLM planning with a **Neuro-Symbolic Case-Based Planner**. When given a complex objective, she does not invent a generic plan from scratch.

*   **Case-Based Retrieval:** She queries her Aurora vector database for past Execution Task Graphs (DAGs) that you have previously approved or executed.
*   **Variablization & HTN Learning:** Using an LLM simply as an adapter, she takes your historical DAG (e.g., your specific, paranoid method for deploying code) and variablizes the inputs (e.g., swapping out target branches). 
*   **Optimized Intent (MaxEnt IRL):** Ashley escapes the "Sub-Optimality Paradox" (blindly copying your typos or inefficient queries) via Inverse Reinforcement Learning. She infers your hidden cognitive parameters (e.g., your specific search cost/satisficing threshold) and executes an *optimized* pathway that perfectly respects your stylistic risk tolerance and thoroughness, without copying your mechanical flaws.

---

### 4. The Agent Loop: WAKE → ReAct → REFLECT → CRITIC
When a turn is initiated, `ashley-agent` runs a meticulously structured multi-round latent refinement pipeline (`loop.ts`):

1.  **WAKE:** Ashley queries `ashley-core` via IPC. She pulls top-K episodic memories (via BGE embeddings in Memvid), your core profile, and your personality traits.
2.  **ReAct (Tool Loop):** A massive local model (`gpt-oss-120b`) reasons and calls tools. This includes executing sandboxed extensions she has written herself, routing unknown intents via the Tool Manager, or navigating the web via her PinchTab isolated Chrome environment.
3.  **REFLECT (The Judge):** Before the user sees anything, a second LLM pass checks every factual claim against the Aurora DB. If she hallucinates a fact or contradicts a stored memory, a correction directive forces a rewrite.
4.  **CRITIC (The Completeness Check):** A final pass verifies that the response actually answers the original prompt, didn't ignore tool results, and has no loose ends.

*Only the final, post-critic draft is emitted to the screen.*

---

### 5. Memory Consolidation & Lifelong Learning
Ashley solves the "catastrophic forgetting" problem of continuous agents via her **Consolidation Worker**.

Instead of stuffing every raw conversation into a massive prompt, Ashley chunks recent episodic turns, runs them through an embedding model, and compares them to existing patterns. If a pattern repeats, she reinforces its mathematical weight. If a pattern is new, she generates a semantic rule (e.g., *"User prefers bullet points when under high cognitive load"*). 

Crucially, Ashley utilizes **turn-based decay**. If you go on vacation, her memory decay pauses. If you are highly active but stop using a specific workflow, the weight of that learned pattern decays by 5% every 50 turns. If it drops below 0.05, it is pruned. She forgets obsolete knowledge organically, ensuring her Theory of Mind always matches your current operational reality.