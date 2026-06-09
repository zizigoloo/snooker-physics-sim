# Interactive Snooker Simulation

## Core Features
* **Custom Physics Engine:** Features a hand-crafted 2D physics system that calculates momentum, friction, and elastic collisions between balls and table cushions in real-time.
* **Interactive Gameplay:** Provides precise user controls for aiming and adjusting cue power, allowing for realistic shot execution.
* **Dynamic State Management:** Tracks complex game rules, including turn progression, score tallying, and foul detection based on the sequence of balls potted.
* **Responsive Rendering:** Utilizes an optimized `draw()` loop to smoothly animate multiple moving objects simultaneously without frame-rate drops.

## Technology Stack
* **Logic & Physics:** Vanilla JavaScript (ES6), p5.js
* **Interface & Layout:** HTML5, CSS3 (`style.css`)

## Architecture Highlights
This application is heavily rooted in Object-Oriented Programming (OOP). The game entities (the cue ball, the red/color balls, and the table cushions) are encapsulated as distinct classes or objects. This modular architecture allows the collision detection algorithms (often based on Circle-Circle and Circle-Line intersection math) to run efficiently across all active entities on the board.

## How to Run
1. Clone this repository to your local machine.
2. Open `index.html` in your web browser, or interact with the live deployment via GitHub Pages.
